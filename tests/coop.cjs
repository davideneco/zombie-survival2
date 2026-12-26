// Phase 8 — co-op à 2 joueurs dans le MÊME navigateur (BroadcastChannel).
// Ouvre DEUX onglets (hôte + client) dans une même instance Chrome, puis :
// appariement, avatar distant, réplication des zombies hôte -> client,
// tirs client -> dégâts autoritaires hôte, dégâts zombie -> client remontés
// à l'hôte, déconnexion propre, et absence de régression solo.
//
// Rendu logiciel headless (~3 fps) : deux onglets qui rendent en même temps
// saturent le CPU et affament le thread principal (timeouts CDP). Le test
// suspend donc la boucle de rendu des pages qui n'en ont pas besoin
// (debugSetRenderPaused) — timers réseau et messages BroadcastChannel
// continuent de tourner. Seules les phases qui exigent la boucle de jeu
// (IA du zombie qui frappe le client, spawn des vagues solo) la reprennent.
// node tests/coop.cjs
const { launchBrowser, openPage, report } = require('./harness.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
/** Journal de progression horodaté (le rapport final n'arrive qu'à la fin). */
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);

/** waitForFunction qui ne jette pas : retourne false en cas de timeout
 *  (le rapport complet est imprimé avec les checks en échec). */
async function waitFor(page, fn, timeout = 60000, polling = 300, ...args) {
  try {
    await page.waitForFunction(fn, { timeout, polling }, ...args);
    return true;
  } catch {
    return false;
  }
}

/**
 * Démarrage de partie SANS page.click : sur une page dont la boucle de
 * rendu est suspendue (debugSetRenderPaused), le clic Puppeteer
 * (scrollIntoView → DOM.getContentQuads) attend une frame du compositor
 * qui ne vient jamais et expire (constaté par sonde). Un clic DOM via
 * evaluate déclenche le même handler « overlay-button », sans dépendre
 * du compositor. Utilisé aussi pour la page solo (fonctionne pareil).
 */
async function startPage(api) {
  await api.page.waitForFunction(
    () => {
      const b = document.getElementById('overlay-button');
      return b && !b.disabled;
    },
    { timeout: 60000, polling: 200 },
  );
  await api.eval(() => document.getElementById('overlay-button').click());
  await api.page.waitForFunction(() => window.__game.getDebugState().state === 'playing', {
    timeout: 30000,
    polling: 100,
  });
}

(async () => {
  const browser = await launchBrowser({
    viewport: { width: 640, height: 360 },
    extraArgs: [
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
  });
  const checks = [];
  let host = null;
  let client = null;
  let solo = null;
  let clientErrors = [];
  try {
    // --- Ouverture séquentielle, chaque page est suspendue dès prête pour
    // laisser tout le CPU à la suivante (rendu logiciel). ---
    host = await openPage(browser, '?coop=host&coopSession=test-coop&coopName=HoteTest');
    await host.eval(() => window.__game.debugSetRenderPaused(true));
    log('hôte ouvert et suspendu');
    client = await openPage(browser, '?coop=join&coopSession=test-coop&coopName=ClientTest');
    await client.eval(() => window.__game.debugSetRenderPaused(true));
    log('client ouvert et suspendu');

    const hs0 = await host.state();
    const cs0 = await client.state();
    checks.push({
      ok:
        hs0.coop?.role === 'host' &&
        cs0.coop?.role === 'client' &&
        hs0.coop.sessionId === 'test-coop' &&
        cs0.coop.sessionId === 'test-coop' &&
        hs0.coop.peerId !== cs0.coop.peerId,
      label: 'rôles hôte/client, session partagée, identifiants distincts',
      detail: `hôte=${hs0.coop?.role}/${hs0.coop?.sessionId} client=${cs0.coop?.role}/${cs0.coop?.sessionId}`,
    });

    // --- 1) Appariement (timers réseau, actifs même suspendu) ---
    const pairedHost = await waitFor(host.page, () => window.__game.getDebugState().coop?.paired === true, 60000);
    const pairedClient = await waitFor(client.page, () => window.__game.getDebugState().coop?.paired === true, 60000);
    const hs1 = await host.state();
    const cs1 = await client.state();
    checks.push({
      ok: pairedHost && pairedClient,
      label: 'appariement hôte ↔ client (BroadcastChannel)',
      detail: `hôte paired=${hs1.coop?.paired}, client paired=${cs1.coop?.paired}`,
    });
    checks.push({
      ok: hs1.coop?.peer?.name === 'ClientTest' && cs1.coop?.peer?.name === 'HoteTest',
      label: 'noms des pairs échangés',
      detail: `hôte voit « ${hs1.coop?.peer?.name} », client voit « ${cs1.coop?.peer?.name} »`,
    });

    // --- Démarrage des deux parties (clic DOM → handler synchrone, sans rAF) ---
    await startPage(host);
    await startPage(client);
    log('parties démarrées, appariement en cours/vérifié');

    // --- 2) Réplication des zombies hôte -> client ---
    // Hôte : situation déterministe — un seul zombie figé à (0, 10.2),
    // couloir de tir éprouvé par tests/arsenal.cjs, loin des pickups.
    await host.eval(() => {
      const g = window.__game;
      g.zombies.reset();
      g.wavePhase = 'intermission';
      g.intermissionTimer = 99999;
      g.debugFreezeZombies(true);
      g.debugSetTimeScale(5);
      g.debugTeleport(0, 0, 12, 0);
      g.debugSpawnZombie(0, 10.2);
    });
    // La sortie de terre du zombie avance dans la boucle de jeu (même gelé) :
    // on reprend brièvement le rendu de l'hôte jusqu'à l'état « chase ».
    // Indispensable : tant qu'il est « spawning », sa hitbox est sous le sol
    // (y = -1,8) et les tirs de la phase suivante passeraient au-dessus.
    // bringToFront obligatoire : en onglet d'arrière-plan, rAF ne tire pas.
    await host.page.bringToFront();
    await host.eval(() => window.__game.debugSetRenderPaused(false));
    await waitFor(
      host.page,
      () => {
        const zs = window.__game.getDebugState().zombies.zombies;
        return zs.length === 1 && zs[0].state === 'chase';
      },
      60000,
    );
    await host.eval(() => window.__game.debugSetRenderPaused(true));
    const replicated = await waitFor(
      client.page,
      () => window.__game.getDebugState().coop?.replicatedZombies === 1,
      90000,
    );
    const hs2 = await host.state();
    const cs2 = await client.state();
    const hz = hs2.zombies.zombies[0];
    const rz = cs2.coop?.replicated?.[0];
    checks.push({
      ok: replicated && rz && hz && Math.abs(rz.x - hz.x) < 0.05 && Math.abs(rz.z - hz.z) < 0.05,
      label: 'réplication zombie hôte → client (nombre + position)',
      detail: `hôte (${hz?.x}, ${hz?.z}) → client (${rz?.x}, ${rz?.z}), répliqués=${cs2.coop?.replicatedZombies}`,
    });
    checks.push({
      ok: cs2.zombies.count === 0,
      label: 'client : aucune IA de zombies locale (zombies simulés par l’hôte)',
      detail: `zombies locaux client=${cs2.zombies.count}, snapshots reçus=${cs2.coop?.counters?.snapshotsReceived}`,
    });

    // --- 3) Avatar distant (capsule + nom) dans les deux sens ---
    log('réplication vérifiée, test des avatars');
    await host.eval(() => window.__game.debugTeleport(2, 0, 10, 0));
    const seenByClient = await waitFor(
      client.page,
      () => {
        const c = window.__game.getDebugState().coop;
        return c?.peer && Math.abs(c.peer.x - 2) < 0.6 && Math.abs(c.peer.z - 10) < 0.6;
      },
      30000,
    );
    const cs3 = await client.state();
    checks.push({
      ok: seenByClient && cs3.coop?.avatarInScene === true,
      label: 'avatar distant visible chez le client (position synchronisée)',
      detail: `pair=${JSON.stringify(cs3.coop?.peer)} avatarInScene=${cs3.coop?.avatarInScene}`,
    });

    await client.eval(() => window.__game.debugTeleport(-3, 0, 8, 0));
    const seenByHost = await waitFor(
      host.page,
      () => {
        const c = window.__game.getDebugState().coop;
        return c?.peer && Math.abs(c.peer.x + 3) < 0.6 && Math.abs(c.peer.z - 8) < 0.6;
      },
      30000,
    );
    const hs3 = await host.state();
    checks.push({
      ok: seenByHost && hs3.coop?.avatarInScene === true,
      label: 'avatar distant visible chez l’hôte (position synchronisée)',
      detail: `pair=${JSON.stringify(hs3.coop?.peer)} avatarInScene=${hs3.coop?.avatarInScene}`,
    });

    // --- 4) Tirs du client → dégâts autoritaires résolus par l'hôte ---
    log('avatars vérifiés, phase de tirs');
    // 8 coups dans le zombie répliqué à (0, 10.2) depuis (0, 0, 12).
    // Séquence téléport → visée → téléport : la deuxième téléportation
    // resynchronise la rotation de la caméra depuis le yaw/pitch à jour
    // (shoot() utilise le quaternion de la caméra — synchrone, sans frame).
    for (let i = 0; i < 8; i++) {
      await client.eval(() => {
        const g = window.__game;
        g.debugTeleport(0, 0, 12);
        g.debugAimAt(0, 1.19, 10.2); // torse (0,66 × 1,8 m)
        g.debugTeleport(0, 0, 12);
        g.debugFireOnce();
      });
      await sleep(250);
    }
    const shotsArrived = await waitFor(
      host.page,
      () => window.__game.getDebugState().coop?.counters?.shotsReceived >= 8,
      30000,
    );
    const cs4 = await client.state();
    const hs4 = await host.state();
    checks.push({
      ok: shotsArrived && cs4.coop?.counters?.shotsSent >= 8,
      label: 'tirs du client signalés à l’hôte (compteurs)',
      detail: `envoyés=${cs4.coop?.counters?.shotsSent}, reçus hôte=${hs4.coop?.counters?.shotsReceived}`,
    });
    const hzAfter = hs4.zombies.zombies[0];
    checks.push({
      ok: !hzAfter || hzAfter.state === 'dead' || hzAfter.hp < 100,
      label: 'dégâts des tirs client appliqués par l’hôte (autorité)',
      detail: hzAfter ? `PV ${hzAfter.hp}, état ${hzAfter.state}` : 'zombie supprimé (cadavre enseveli)',
    });
    const dmgReplicated = await waitFor(
      client.page,
      () => {
        const c = window.__game.getDebugState().coop;
        const r = c?.replicated?.[0];
        return c?.replicatedZombies === 0 || (r && (r.hp < 100 || r.state === 'dead'));
      },
      30000,
    );
    const cs5 = await client.state();
    checks.push({
      ok: dmgReplicated,
      label: 'dégâts répliqués hôte → client (PV / état / disparition)',
      detail: `répliqués=${cs5.coop?.replicatedZombies}, premier=${JSON.stringify(cs5.coop?.replicated?.[0])}`,
    });
    checks.push({
      ok: cs5.score >= 100,
      label: 'score du kill crédité au client tireur',
      detail: `score client=${cs5.score}`,
    });

    // --- 5) Un zombie de l'hôte blesse le client, remonté à l'hôte ---
    log('tirs vérifiés, phase dégât zombie → client (reprise du rendu hôte)');
    // Client isolé à (-6, 4), hôte loin à (10, 0) : le zombie B spawné à
    // 1,2 m du client le prend pour cible (joueur vivant le plus proche).
    // Seule phase qui reprend la boucle de rendu de l'hôte (IA du zombie).
    await client.eval(() => window.__game.debugTeleport(-6, 0, 4, 0));
    await waitFor(
      host.page,
      () => {
        const c = window.__game.getDebugState().coop;
        return c?.peer && Math.abs(c.peer.x + 6) < 0.6 && Math.abs(c.peer.z - 4) < 0.6;
      },
      30000,
    );
    await host.page.bringToFront();
    await host.eval(() => {
      const g = window.__game;
      g.debugTeleport(10, 0, 0, 0);
      g.debugSpawnZombie(-6, 5.2);
      g.debugFreezeZombies(false);
      g.debugSetTimeScale(5);
      g.debugSetRenderPaused(false); // l'IA du zombie tourne dans la boucle
    });
    const clientHurt = await waitFor(
      client.page,
      () => window.__game.getDebugState().coop?.counters?.damageReceived >= 1,
      90000,
    );
    await host.eval(() => {
      window.__game.debugFreezeZombies(true); // stoppe les coups suivants
      window.__game.debugSetRenderPaused(true);
    });
    const cs6 = await client.state();
    checks.push({
      ok: clientHurt && cs6.player.health < 100,
      label: 'zombie de l’hôte blesse le joueur client (playerDamage)',
      detail: `PV client=${cs6.player.health}, damageReceived=${cs6.coop?.counters?.damageReceived}`,
    });
    const ackSeen = await waitFor(
      host.page,
      () => {
        const c = window.__game.getDebugState().coop;
        return c?.counters?.damageAcksReceived >= 1 && c?.peer && c.peer.health < 100;
      },
      30000,
    );
    const hs6 = await host.state();
    checks.push({
      ok: ackSeen,
      label: 'dégâts infligés au joueur distant transmis à l’hôte (accusé)',
      detail: `acks=${hs6.coop?.counters?.damageAcksReceived}, santé pair vue par l'hôte=${hs6.coop?.peer?.health}`,
    });

    // --- 6) Déconnexion propre ---
    log('dégâts vérifiés, phase déconnexion');
    // Journalise les messages HUD via MutationObserver (le message s'efface
    // après 4 s : on ne veut pas dépendre du timing de lecture).
    await host.eval(() => {
      window.__coopNoticeLog = [];
      const el = document.getElementById('coop-notice');
      new MutationObserver(() => {
        window.__coopNoticeLog.push({ text: el.textContent, shown: el.classList.contains('show') });
      }).observe(el, { attributes: true, childList: true, subtree: true, characterData: true });
    });
    clientErrors = client.errors; // capturés avant fermeture de la page
    await client.page.close(); // pas de beforeunload : détecté par timeout de silence (3 s)
    client = null;
    const disconnected = await waitFor(
      host.page,
      () => window.__game.getDebugState().coop?.paired === false,
      30000,
    );
    const hs7 = await host.state();
    checks.push({
      ok: disconnected && hs7.coop?.peer === null && hs7.coop?.avatarInScene === false,
      label: 'déconnexion propre : pair perdu, avatar retiré',
      detail: `paired=${hs7.coop?.paired}, peer=${hs7.coop?.peer}, avatarInScene=${hs7.coop?.avatarInScene}`,
    });
    const noticeLog = await host.eval(() => window.__coopNoticeLog);
    checks.push({
      ok: noticeLog.some((e) => /déconnecté/i.test(e.text) && e.shown),
      label: 'message HUD « coéquipier déconnecté »',
      detail: JSON.stringify(noticeLog.slice(-2)),
    });

    // --- 7) Absence de régression solo (même navigateur, hôte co-op toujours ouvert) ---
    log('déconnexion vérifiée, phase solo');
    solo = await openPage(browser, ''); // aucun paramètre coop — rend normalement
    const ss0 = await solo.state();
    await solo.page.bringToFront();
    await startPage(solo);
    await solo.eval(() => window.__game.debugSetTimeScale(10));
    const soloSpawned = await waitFor(
      solo.page,
      () => window.__game.getDebugState().zombies.count > 0,
      90000,
      500,
    );
    const ss1 = await solo.state();
    checks.push({
      ok: ss0.coop === null && ss1.coop === null,
      label: 'solo : aucune session co-op sans paramètre ?coop',
      detail: `coop=${JSON.stringify(ss1.coop)}`,
    });
    checks.push({
      ok: soloSpawned && ss1.zombies.waveActive === true && ss1.zombies.count > 0,
      label: 'solo : vagues et zombies identiques à avant',
      detail: `vague=${ss1.wave}, waveActive=${ss1.zombies.waveActive}, zombies=${ss1.zombies.count}`,
    });

    const errors = [...host.errors, ...clientErrors, ...solo.errors];
    const ok = report('coop (phase 8)', checks, errors);
    await browser.close();
    process.exit(ok ? 0 : 1);
  } catch (e) {
    console.error('ERREUR harnais :', e);
    try {
      await browser.close();
    } catch {
      /* ignore */
    }
    process.exit(2);
  }
})();
