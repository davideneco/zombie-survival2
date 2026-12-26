// Phase 8 suite — co-op INTER-MACHINES via le serveur WebSocket dédié
// (server/coop.mjs). Démarre le serveur sur un port de test éphémère, puis
// ouvre DEUX pages Puppeteer (hôte + client) pointant vers ce serveur par
// `?coop=…&server=ws://localhost:PORT`. En mode `server`, CoopSession ne
// crée QU'un transport WebSocket (jamais de BroadcastChannel) : l'appariement
// et tous les échanges passent donc obligatoirement par le serveur — vérifié
// en outre côté serveur (identifiants attribués, salon, compteurs de relais,
// bye synthétisé). Vérifie : transport sélectionné, identifiants serveur,
// appariement, noms échangés, réplication des zombies hôte -> client, avatar
// distant dans les deux sens, heartbeat ping/pong, déconnexion propre,
// timeout d'un client muet, et BroadcastChannel inchangé par défaut.
//
// Rendu logiciel headless (~3 fps) : comme tests/coop.cjs, le rendu des pages
// est suspendu (debugSetRenderPaused) — seuls les timers réseau tournent ;
// seule la phase « sortie de terre » du zombie reprend brièvement la boucle
// de l'hôte. Le serveur de test est refermé à la fin (même en cas d'échec).
// node tests/coop-ws.cjs
const { launchBrowser, openPage, report } = require('./harness.cjs');
const WebSocket = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
/** Journal de progression horodaté (le rapport final n'arrive qu'à la fin). */
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);

/** waitForFunction qui ne jette pas : retourne false en cas de timeout. */
async function waitFor(page, fn, timeout = 60000, polling = 300, ...args) {
  try {
    await page.waitForFunction(fn, { timeout, polling }, ...args);
    return true;
  } catch {
    return false;
  }
}

/** Équivalent côté Node : attend qu'une fonction synchrone devienne vraie. */
async function waitForNode(fn, timeout = 10000, polling = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return true;
    await sleep(polling);
  }
  return false;
}

/** Démarrage de partie SANS page.click (voir tests/coop.cjs) : clic DOM via
 *  evaluate, qui ne dépend pas du compositor quand le rendu est suspendu. */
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
  // --- Serveur WebSocket de test : port éphémère (0), heartbeat et timeout
  // applicatif raccourcis pour les vérifier dans un temps raisonnable (le
  // heartbeat tolère 3 pongs manqués : la machine est saturée en rendu
  // logiciel, un pong peut arriver en retard). ---
  const { createCoopServer } = await import('../server/coop.mjs');
  const coopServer = createCoopServer({
    port: 0,
    heartbeatMs: 2000,
    clientTimeoutMs: 8000,
    silent: true,
  });
  const port = await coopServer.listen();
  const serverUrl = `ws://localhost:${port}`;
  log(`serveur co-op de test à l'écoute sur ${serverUrl}`);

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
  let ghost = null;
  let clientErrors = [];
  try {
    // --- Ouverture séquentielle, chaque page suspendue dès prête (rendu
    // logiciel) — même discipline que tests/coop.cjs. ---
    host = await openPage(
      browser,
      `?coop=host&coopSession=test-ws&coopName=HoteWs&server=${serverUrl}`,
    );
    await host.eval(() => window.__game.debugSetRenderPaused(true));
    log('hôte ouvert et suspendu');
    client = await openPage(
      browser,
      `?coop=join&coopSession=test-ws&coopName=ClientWs&server=${serverUrl}`,
    );
    await client.eval(() => window.__game.debugSetRenderPaused(true));
    log('client ouvert et suspendu');

    const hs0 = await host.state();
    const cs0 = await client.state();
    checks.push({
      ok:
        hs0.coop?.transport === 'websocket' &&
        cs0.coop?.transport === 'websocket' &&
        hs0.coop?.role === 'host' &&
        cs0.coop?.role === 'client' &&
        hs0.coop.sessionId === 'test-ws' &&
        cs0.coop.sessionId === 'test-ws',
      label: 'transport WebSocket sélectionné par ?server=… (rôles et session)',
      detail: `hôte=${hs0.coop?.transport}/${hs0.coop?.role} client=${cs0.coop?.transport}/${cs0.coop?.role}`,
    });

    // --- 1) Appariement via le serveur (seul transport créé en mode `server`) ---
    const pairedHost = await waitFor(host.page, () => window.__game.getDebugState().coop?.paired === true, 60000);
    const pairedClient = await waitFor(client.page, () => window.__game.getDebugState().coop?.paired === true, 60000);
    const hs1 = await host.state();
    const cs1 = await client.state();
    checks.push({
      ok: pairedHost && pairedClient,
      label: 'appariement hôte ↔ client via le serveur WebSocket',
      detail: `hôte paired=${hs1.coop?.paired}, client paired=${cs1.coop?.paired}`,
    });

    // --- 2) Identifiants attribués par le serveur : chaque pair voit
    // l'identifiant que le serveur a donné à l'autre (champ `from` réécrit
    // par le relais), et le salon côté serveur liste les deux. ---
    const srv1 = coopServer.getDebugState();
    const room1 = srv1.rooms.find((r) => r.session === 'test-ws');
    const serverIds = (room1?.players ?? []).map((p) => p.id).sort();
    checks.push({
      ok:
        hs1.coop?.peer?.id === cs1.coop?.peerId &&
        cs1.coop?.peer?.id === hs1.coop?.peerId &&
        hs1.coop?.peerId !== cs1.coop?.peerId &&
        serverIds.length === 2 &&
        serverIds.includes(hs1.coop?.peerId) &&
        serverIds.includes(cs1.coop?.peerId),
      label: 'identifiants joueur attribués par le serveur (cohérents des deux côtés)',
      detail: `salon=${JSON.stringify(serverIds)} hôte=${hs1.coop?.peerId} client=${cs1.coop?.peerId}`,
    });
    checks.push({
      ok: hs1.coop?.peer?.name === 'ClientWs' && cs1.coop?.peer?.name === 'HoteWs',
      label: 'noms des pairs échangés via le relais',
      detail: `hôte voit « ${hs1.coop?.peer?.name} », client voit « ${cs1.coop?.peer?.name} »`,
    });

    // --- Démarrage des deux parties (clic DOM, rendu suspendu) ---
    await startPage(host);
    await startPage(client);
    log('parties démarrées');

    // --- 3) Réplication des zombies hôte -> client (par le serveur) ---
    // Situation déterministe identique à tests/coop.cjs : un seul zombie
    // figé à (0, 10.2), hôte en (0, 0, 12).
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
    // La sortie de terre avance dans la boucle de jeu : on reprend
    // brièvement le rendu de l'hôte jusqu'à l'état « chase ».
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
      label: 'réplication zombie hôte → client via le serveur (nombre + position)',
      detail: `hôte (${hz?.x}, ${hz?.z}) → client (${rz?.x}, ${rz?.z}), répliqués=${cs2.coop?.replicatedZombies}`,
    });
    checks.push({
      ok: cs2.zombies.count === 0,
      label: 'client : aucune IA de zombies locale (toujours simulés par l’hôte)',
      detail: `zombies locaux client=${cs2.zombies.count}, snapshots reçus=${cs2.coop?.counters?.snapshotsReceived}`,
    });

    // --- 4) Avatar distant dans les deux sens ---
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

    // --- 5) Heartbeat ping/pong et relais effectifs côté serveur ---
    const srv2 = coopServer.getDebugState();
    checks.push({
      ok: srv2.stats.pongsReceived >= 2 && srv2.stats.pingsSent >= 2 && srv2.stats.messagesRelayed > 0,
      label: 'heartbeat ping/pong et relais de messages côté serveur',
      detail: `pings=${srv2.stats.pingsSent}, pongs=${srv2.stats.pongsReceived}, relayés=${srv2.stats.messagesRelayed}`,
    });

    // --- 6) Déconnexion propre : fermeture de la page client -> le serveur
    // détecte la socket morte et synthétise un « bye » pour l'hôte. ---
    log('avatars vérifiés, phase déconnexion');
    await host.eval(() => {
      window.__coopNoticeLog = [];
      const el = document.getElementById('coop-notice');
      new MutationObserver(() => {
        window.__coopNoticeLog.push({ text: el.textContent, shown: el.classList.contains('show') });
      }).observe(el, { attributes: true, childList: true, subtree: true, characterData: true });
    });
    clientErrors = client.errors; // capturés avant fermeture de la page
    await client.page.close(); // socket WS morte -> bye synthétisé serveur
    client = null;
    const disconnected = await waitFor(
      host.page,
      () => window.__game.getDebugState().coop?.paired === false,
      30000,
    );
    const hs4 = await host.state();
    checks.push({
      ok: disconnected && hs4.coop?.peer === null && hs4.coop?.avatarInScene === false,
      label: 'déconnexion propre : pair perdu, avatar retiré (bye synthétisé)',
      detail: `paired=${hs4.coop?.paired}, peer=${hs4.coop?.peer}, avatarInScene=${hs4.coop?.avatarInScene}`,
    });
    const noticeLog = await host.eval(() => window.__coopNoticeLog);
    checks.push({
      ok: noticeLog.some((e) => /déconnecté/i.test(e.text) && e.shown),
      label: 'message HUD « coéquipier déconnecté »',
      detail: JSON.stringify(noticeLog.slice(-2)),
    });
    const srv3 = coopServer.getDebugState();
    const room3 = srv3.rooms.find((r) => r.session === 'test-ws');
    checks.push({
      ok: (room3?.players ?? []).length === 1,
      label: 'salon côté serveur : le client parti est retiré',
      detail: `joueurs restants=${JSON.stringify((room3?.players ?? []).map((p) => p.name))}`,
    });

    // --- 7) Timeout applicatif : un client BRUT qui rejoint le salon puis
    // se tait est déconnecté par le serveur (bye synthétisé à l'hôte). ---
    log('déconnexion vérifiée, phase client muet (timeout serveur)');
    ghost = new WebSocket(`${serverUrl}/?session=test-ws&name=Fantome&role=client`);
    const ghostInbox = [];
    ghost.on('message', (d) => ghostInbox.push(JSON.parse(d.toString())));
    await new Promise((resolve, reject) => {
      ghost.on('open', resolve);
      ghost.on('error', reject);
    });
    const gotAssigned = await waitForNode(() => ghostInbox.some((m) => m.t === 'assigned'), 5000);
    const ghostId = ghostInbox.find((m) => m.t === 'assigned')?.id;
    ghost.send(JSON.stringify({ t: 'hello', from: ghostId ?? '?', name: 'Fantome', role: 'client' }));
    const pairedGhost = await waitFor(
      host.page,
      () => {
        const c = window.__game.getDebugState().coop;
        return c?.paired === true && c?.peer?.name === 'Fantome';
      },
      30000,
    );
    checks.push({
      ok: gotAssigned && typeof ghostId === 'string' && pairedGhost,
      label: 'client brut : identifiant attribué puis appariement relayé',
      detail: `assigned=${ghostId}, hôte apparié avec Fantome=${pairedGhost}`,
    });
    // Fantome ne renvoie RIEN : le timeout applicatif du serveur doit le
    // déconnecter (l'hôte le perd aussi par son propre timeout de 3 s).
    const timedOut = await waitForNode(() => coopServer.getDebugState().stats.timeouts >= 1, 20000);
    const unpairedAgain = await waitFor(
      host.page,
      () => window.__game.getDebugState().coop?.paired === false,
      30000,
    );
    const srv4 = coopServer.getDebugState();
    const room4 = srv4.rooms.find((r) => r.session === 'test-ws');
    checks.push({
      ok: timedOut && unpairedAgain && (room4?.players ?? []).length === 1,
      label: 'timeout serveur : client muet déconnecté, hôte à nouveau seul',
      detail: `timeouts=${srv4.stats.timeouts}, paired=${unpairedAgain ? 'false' : 'true'}, salon=${JSON.stringify((room4?.players ?? []).map((p) => p.name))}`,
    });
    try {
      ghost.terminate();
    } catch {
      /* déjà fermé */
    }
    ghost = null;

    // --- 8) Non-régression : sans paramètre `server`, le transport reste
    // BroadcastChannel (défaut inchangé). ---
    log('timeout vérifié, phase transport par défaut');
    const bcPage = await openPage(browser, '?coop=host&coopSession=test-bc&coopName=BcHost');
    const bs0 = await bcPage.state();
    checks.push({
      ok: bs0.coop?.transport === 'broadcast' && bs0.coop?.role === 'host',
      label: 'sans ?server= : transport BroadcastChannel par défaut inchangé',
      detail: `transport=${bs0.coop?.transport}`,
    });
    await bcPage.close();

    const errors = [...host.errors, ...clientErrors];
    const ok = report('coop-ws (phase 8 suite)', checks, errors);
    await browser.close();
    await coopServer.close();
    log('serveur de test refermé');
    process.exit(ok ? 0 : 1);
  } catch (e) {
    console.error('ERREUR harnais :', e);
    try {
      if (ghost) ghost.terminate();
      await browser.close();
      await coopServer.close();
    } catch {
      /* ignore */
    }
    process.exit(2);
  }
})();
