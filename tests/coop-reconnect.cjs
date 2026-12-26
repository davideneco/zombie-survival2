// Phase 8 robustesse — RECONNEXION AUTOMATIQUE + reprise de session +
// réplication SKINNÉE des zombies (deux chantiers mesurables).
//
// Volet A (preuve serveur, clients WebSocket bruts en Node, rapide et
// déterministe) : coupure sèche d'un client → identifiant placé au
// cimetière + « bye » synthétisé à l'hôte ; reconnexion avec `resume` →
// MÊME identifiant ressuscité ; réclamation de l'identifiant d'une
// connexion ENCORE OUVERTE → remplacement propre (old socket notifiée
// « replaced », aucun doublon, pas de fantôme).
//
// Volet B (preuve navigateur, deux pages Puppeteer comme tests/coop-ws.cjs) :
// coupure de la socket du client pilotée DEPUIS le serveur, puis
// reconnexion AUTOMATIQUE côté client (backoff exponentiel plafonné,
// indicateur HUD « reconnexion… », même identifiant, sans rechargement de
// la page), re-pairage sans avatar fantôme, reprise des snapshots 10 Hz,
// et réplique zombie en VRAI modèle skinné (même GLB que l'hôte, clip
// rejoué) — pas une capsule.
//
// Rendu logiciel headless (~3 fps) : rendu suspendu (debugSetRenderPaused),
// seuls les timers réseau tournent ; la sortie de terre du zombie reprend
// brièvement la boucle de l'hôte. Le serveur de test éphémère est refermé
// à la fin (même en cas d'échec). Le serveur Vite de dev n'est pas touché.
// node tests/coop-reconnect.cjs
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

/** Démarrage de partie SANS page.click (clic DOM via evaluate, identique à
 *  tests/coop-ws.cjs : ne dépend pas du compositor quand le rendu est
 *  suspendu). */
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

// --- Volet A : preuve serveur avec des clients WebSocket bruts ------------

async function nodePart(coopServer, serverUrl, checks) {
  const session = 'test-reconnect-node';
  const open = (params) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`${serverUrl}/?${params}`);
      const inbox = [];
      ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
      ws.on('open', () => resolve({ ws, inbox }));
      ws.on('error', reject);
    });
  const waitAssigned = async (inbox) => {
    const ok = await waitForNode(() => inbox.some((m) => m.t === 'assigned'), 5000);
    return ok ? inbox.find((m) => m.t === 'assigned').id : null;
  };

  const H = await open(`session=${session}&name=H&role=host`);
  const idH = await waitAssigned(H.inbox);
  const C = await open(`session=${session}&name=C&role=client`);
  const idC = await waitAssigned(C.inbox);
  checks.push({
    ok: !!idH && !!idC && idH !== idC,
    label: 'A1 identifiants attribués par le serveur (hôte + client bruts)',
    detail: `hôte=${idH} client=${idC}`,
  });

  // Coupure sèche de C pilotée depuis le serveur (terminate = pas de close).
  const room = coopServer.rooms.get(session);
  room.get(idC).ws.terminate();
  const gone = await waitForNode(() => !coopServer.rooms.get(session)?.has(idC), 5000);
  const srv1 = coopServer.getDebugState();
  const resumable = srv1.resumable.find((r) => r.session === session)?.ids ?? [];
  const byeSeen = H.inbox.some((m) => m.t === 'bye' && m.from === idC);
  checks.push({
    ok: gone && resumable.includes(idC) && byeSeen,
    label: 'A2 coupure : identifiant au cimetière + « bye » synthétisé à l’hôte',
    detail: `resumable=${JSON.stringify(resumable)} byeVu=${byeSeen}`,
  });

  // Reconnexion de C avec `resume` → le serveur ressuscite le MÊME id.
  const C2 = await open(`session=${session}&name=C&role=client&resume=${idC}`);
  const idC2 = await waitAssigned(C2.inbox);
  const srv2 = coopServer.getDebugState();
  const room2 = srv2.rooms.find((r) => r.session === session);
  checks.push({
    ok: idC2 === idC && srv2.stats.resumed >= 1 && (room2?.players.length ?? 0) === 2,
    label: 'A3 reprise de session : même identifiant ressuscité, salon à 2 joueurs',
    detail: `id=${idC2} (attendu ${idC}), resumed=${srv2.stats.resumed}, salon=${JSON.stringify((room2?.players ?? []).map((p) => p.id))}`,
  });

  // Remplacement propre : D réclame l'identifiant de H ENCORE CONNECTÉ.
  const D = await open(`session=${session}&name=D&role=host&resume=${idH}`);
  const idD = await waitAssigned(D.inbox);
  const replacedSeen = await waitForNode(() => H.inbox.some((m) => m.t === 'replaced'), 5000);
  const srv3 = coopServer.getDebugState();
  const room3 = srv3.rooms.find((r) => r.session === session);
  const ids3 = (room3?.players ?? []).map((p) => p.id);
  checks.push({
    ok:
      idD === idH &&
      replacedSeen &&
      srv3.stats.replaced >= 1 &&
      ids3.length === 2 &&
      new Set(ids3).size === 2,
    label: 'A4 remplacement propre : vieille socket notifiée « replaced », aucun doublon',
    detail: `idD=${idD} (attendu ${idH}), replaced=${srv3.stats.replaced}, salon=${JSON.stringify(ids3)}`,
  });

  for (const c of [H, C, C2, D]) {
    try {
      c.ws.terminate();
    } catch {
      /* déjà fermé */
    }
  }
}

// --- Volet B : preuve navigateur (reconnexion auto + réplication skinnée) --

async function browserPart(coopServer, serverUrl, checks) {
  const browser = await launchBrowser({
    viewport: { width: 640, height: 360 },
    extraArgs: [
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
  });
  let host = null;
  let client = null;
  const clientErrors = [];
  try {
    host = await openPage(
      browser,
      `?coop=host&coopSession=test-reconnect&coopName=HoteR&server=${serverUrl}`,
    );
    await host.eval(() => window.__game.debugSetRenderPaused(true));
    log('hôte ouvert et suspendu');
    client = await openPage(
      browser,
      `?coop=join&coopSession=test-reconnect&coopName=ClientR&server=${serverUrl}`,
    );
    await client.eval(() => window.__game.debugSetRenderPaused(true));
    log('client ouvert et suspendu');

    // --- B1 : appariement initial via le serveur ---
    const pairedH = await waitFor(host.page, () => window.__game.getDebugState().coop?.paired === true, 60000);
    const pairedC = await waitFor(client.page, () => window.__game.getDebugState().coop?.paired === true, 60000);
    const hs0 = await host.state();
    const cs0 = await client.state();
    const idHost = hs0.coop?.peerId;
    const idClient = cs0.coop?.peerId;
    checks.push({
      ok: pairedH && pairedC && !!idHost && !!idClient && idHost !== idClient,
      label: 'B1 appariement initial hôte ↔ client via le serveur',
      detail: `hôte=${idHost} client=${idClient}`,
    });

    // --- Parties démarrées + zombie déterministe côté hôte (comme coop-ws) ---
    await startPage(host);
    await startPage(client);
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
    // Sortie de terre : on reprend brièvement la boucle de l'hôte.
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
    log('parties démarrées, zombie hôte en chase');

    // --- B2/B3 : la réplique côté client est un VRAI modèle skinné ---
    const repOk = await waitFor(
      client.page,
      () => window.__game.getDebugState().coop?.replicatedZombies === 1,
      90000,
    );
    const cs1 = await client.state();
    const r1 = cs1.coop?.replicated?.[0];
    checks.push({
      ok: repOk && !!r1 && r1.kind === 'skinned' && r1.skinned === true && r1.tris > 10000,
      label: 'B2 réplique zombie = vrai modèle skinné (même GLB que l’hôte, pas une capsule)',
      detail: `kind=${r1?.kind} skinned=${r1?.skinned} tris=${r1?.tris}`,
    });
    checks.push({
      ok:
        !!r1 &&
        typeof r1.clip === 'string' &&
        r1.clip.length > 0 &&
        cs1.coop?.replicatedGroupChildren === 1,
      label: 'B3 clip d’animation rejoué depuis le snapshot + aucun groupe fantôme',
      detail: `clip=${r1?.clip} enfantsGroupe=${cs1.coop?.replicatedGroupChildren}`,
    });
    const replicaId = r1?.id;
    const snapsBefore = cs1.coop?.counters?.snapshotsReceived ?? 0;

    // --- Préparation de la coupure : observateur HUD + marqueur anti-reload ---
    await client.eval(() => {
      window.__marker = 42; // prouve que la page n'est PAS rechargée
      window.__noticeLog = [];
      const el = document.getElementById('coop-notice');
      new MutationObserver(() => {
        window.__noticeLog.push({ text: el.textContent, shown: el.classList.contains('show') });
      }).observe(el, { attributes: true, childList: true, subtree: true, characterData: true });
    });

    // --- B4 : coupure sèche de la socket client, pilotée depuis le serveur ---
    log('coupure de la socket client (terminate côté serveur)');
    const room = coopServer.rooms.get('test-reconnect');
    room.get(idClient).ws.terminate();
    const sawRetry = await waitFor(
      client.page,
      () => window.__game.getDebugState().coop?.reconnect?.attemptsTotal >= 1,
      20000,
    );
    const noticeLog1 = await client.eval(() => window.__noticeLog);
    checks.push({
      ok: sawRetry && noticeLog1.some((e) => /reconnexion/i.test(e.text) && e.shown),
      label: 'B4 coupure détectée : backoff engagé + indicateur HUD « reconnexion… »',
      detail: JSON.stringify(noticeLog1.slice(-2)),
    });

    // --- B5/B6 : reconnexion AUTOMATIQUE avec reprise de session ---
    const repaired = await waitFor(
      client.page,
      () => window.__game.getDebugState().coop?.paired === true,
      60000,
    );
    const cs2 = await client.state();
    const marker = await client.eval(() => window.__marker);
    const srvB = coopServer.getDebugState();
    const roomB = srvB.rooms.find((r) => r.session === 'test-reconnect');
    const idsB = (roomB?.players ?? []).map((p) => p.id).sort();
    checks.push({
      ok:
        repaired &&
        cs2.coop?.peerId === idClient &&
        cs2.coop?.reconnect?.succeeded >= 1 &&
        marker === 42,
      label: 'B5 reconnexion automatique : même identifiant, session conservée (pas de rechargement)',
      detail: `peerId=${cs2.coop?.peerId} (attendu ${idClient}), succeeded=${cs2.coop?.reconnect?.succeeded}, marker=${marker}`,
    });
    checks.push({
      ok:
        srvB.stats.resumed + srvB.stats.replaced >= 1 &&
        idsB.length === 2 &&
        idsB.includes(idClient) &&
        idsB.includes(idHost),
      label: 'B6 serveur : reprise acceptée, salon à 2 joueurs sans doublon',
      detail: `resumed=${srvB.stats.resumed} replaced=${srvB.stats.replaced} salon=${JSON.stringify(idsB)}`,
    });

    // --- B7 : re-pairage côté hôte SANS avatar fantôme ---
    const hostRepaired = await waitFor(
      host.page,
      () => window.__game.getDebugState().coop?.paired === true,
      30000,
    );
    const hs3 = await host.state();
    const cs3 = await client.state();
    checks.push({
      ok:
        hostRepaired &&
        hs3.coop?.peer?.id === idClient &&
        hs3.coop?.avatarGroupsInScene === 1 &&
        cs3.coop?.avatarGroupsInScene === 1,
      label: 'B7 re-pairage sans fantôme : un seul avatar de chaque côté',
      detail: `pairHôte=${hs3.coop?.peer?.id} avatarsHôte=${hs3.coop?.avatarGroupsInScene} avatarsClient=${cs3.coop?.avatarGroupsInScene}`,
    });

    // --- B8 : reprise des snapshots — même zombie, toujours skinné ---
    const snapResumed = await waitFor(
      client.page,
      (id, before) => {
        const c = window.__game.getDebugState().coop;
        return (
          c?.replicatedZombies === 1 &&
          c.replicated[0].id === id &&
          c.counters.snapshotsReceived > before
        );
      },
      60000,
      300,
      replicaId,
      snapsBefore,
    );
    const cs4 = await client.state();
    checks.push({
      ok: snapResumed && cs4.coop?.replicated?.[0]?.kind === 'skinned',
      label: 'B8 reprise de session : snapshots 10 Hz reprennent, même zombie skinné répliqué',
      detail: `id=${cs4.coop?.replicated?.[0]?.id} (attendu ${replicaId}) kind=${cs4.coop?.replicated?.[0]?.kind} snapshots=${cs4.coop?.counters?.snapshotsReceived} (avant ${snapsBefore})`,
    });

    // --- B9 : backoff configurable et plafonné (valeurs de debug) ---
    const rc = cs4.coop?.reconnect ?? {};
    checks.push({
      ok: rc.maxAttempts === 10 && rc.baseDelayMs === 500 && rc.maxDelayMs === 8000,
      label: 'B9 backoff exponentiel plafonné configurable (0,5 s → 8 s, 10 essais par défaut)',
      detail: JSON.stringify(rc),
    });

    clientErrors.push(...client.errors);
    return [...host.errors, ...clientErrors];
  } finally {
    try {
      await browser.close();
    } catch {
      /* ignore */
    }
  }
}

(async () => {
  // Serveur WebSocket de test : port éphémère, heartbeat/timeout raccourcis
  // (même discipline que tests/coop-ws.cjs), fenêtre de reprise large.
  const { createCoopServer } = await import('../server/coop.mjs');
  const coopServer = createCoopServer({
    port: 0,
    heartbeatMs: 2000,
    clientTimeoutMs: 8000,
    resumeWindowMs: 60000,
    silent: true,
  });
  const port = await coopServer.listen();
  const serverUrl = `ws://localhost:${port}`;
  log(`serveur co-op de test à l'écoute sur ${serverUrl}`);

  const checks = [];
  let errors = [];
  try {
    await nodePart(coopServer, serverUrl, checks);
    log('volet A (serveur) terminé');
    errors = await browserPart(coopServer, serverUrl, checks);
  } catch (e) {
    console.error('ERREUR harnais :', e);
    errors.push(`harnais: ${e.message}`);
  } finally {
    await coopServer.close();
    log('serveur de test refermé');
  }
  const ok = report('coop-reconnect (phase 8 robustesse)', checks, errors);
  process.exit(ok ? 0 : 1);
})();
