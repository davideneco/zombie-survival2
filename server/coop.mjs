// Serveur co-op WebSocket dédié (phase 8 suite) — FPS zombie.
//
// Rôle : porter le co-op au-delà du même navigateur (BroadcastChannel) vers
// du **jeu inter-machines**, en réutilisant le protocole de messages de
// `src/core/Coop.ts` TEL QUEL (hello/welcome/state/shot/zombies/
// playerDamage/damaged/score/bye). Le serveur :
// - gère des **salons de session** (même logique que le paramètre
//   `coopSession` : deux joueurs qui partagent la même session se trouvent
//   dans le même salon, 2 joueurs maximum par salon) ;
// - **attribue l'identifiant joueur** (`assigned`) à la connexion — il
//   garantit aussi l'identité de l'expéditeur en réécrivant le champ `from`
//   de chaque message relayé ;
// - **relai** les messages du protocole entre les pairs du salon ;
// - gère join/leave/déconnexion : un depart volontaire (`bye`) est relayé,
//   une déconnexion intempestive (fermeture de socket, heartbeat ou timeout)
//   produit un **`bye` synthétisé** au nom du joueur parti, que le client
//   restant traite exactement comme un `bye` natif ;
// - **heartbeat ping/pong** (le navigateur répond aux pings tout seul) et
//   **timeout applicatif** sur un client devenu muet.
//
// **Limite assumée de cette étape** : le modèle reste **hôte-autoritaire**.
// Le serveur RELAYE et arbitre la connexion, il ne simule PAS les zombies
// (IA, vagues et dégâts restent calculés par le navigateur de l'hôte).
// La simulation autoritative côté serveur est la prochaine étape.
//
// Usage :
//   npm run coop                  # port 8787 (défaut)
//   COOP_PORT=9000 npm run coop   # port personnalisé
//   node server/coop.mjs 9000     # idem en argument
//
// Cote client : `?coop=host&server=ws://localhost:8787` (ou `?coop=join`).

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

/** Port d'écoute par défaut (surchargeable par COOP_PORT ou argv[2]). */
const DEFAULT_PORT = 8787;
/** 2 joueurs maximum par salon, comme la v1 BroadcastChannel. */
const MAX_JOUEURS_PAR_SALON = 2;
/** Heartbeat ping/pong (ms) — détecte les connexions mortes. */
const HEARTBEAT_MS = 10000;
/** Pongs consécutifs sans réponse tolérés avant de terminer une connexion :
 *  un pong peut arriver en retard sur machine chargée (rendu logiciel) —
 *  on ne tue pas une connexion saine au premier retard. */
const PONGS_MANQUS_MAX = 3;
/** Timeout applicatif (ms) : un client qui n'émet PLUS AUCUN MESSAGE au-delà
 *  est déconnecté. Un client de jeu émet au moins un hello toutes les 400 ms
 *  (non apparié) ou un state toutes les 100 ms (apparié) ; la marge couvre
 *  les blocages longs du thread principal (compilation de shaders, etc.). */
const CLIENT_TIMEOUT_MS = 30000;
/** Taille maximale d'un message (les snapshots de zombies sont petits). */
const MAX_PAYLOAD = 1024 * 1024;

/**
 * Crée le serveur co-op (sans l'écouter) — exporté pour les tests, qui
 * l'utilisent sur un port éphémère puis le referment.
 * Options : { port, heartbeatMs, clientTimeoutMs, silent }.
 */
export function createCoopServer(options = {}) {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const clientTimeoutMs = options.clientTimeoutMs ?? CLIENT_TIMEOUT_MS;
  const silent = options.silent ?? false;
  const log = (...a) => {
    if (!silent) console.log('[coop]', ...a);
  };

  /** Salons : sessionId -> Map<playerId, connexion>. */
  const rooms = new Map();
  let nextPlayerNumber = 1;
  /** Compteurs de debug (tests headless). */
  const stats = {
    connections: 0,
    messagesRelayed: 0,
    pingsSent: 0,
    pongsReceived: 0,
    timeouts: 0,
    rejected: 0,
  };

  // Petit serveur HTTP : répondeur de santé sur `/` + attache du WebSocket.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Serveur co-op FPS zombie (WebSocket) — voir README.md, section co-op.\n');
  });
  const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD });

  /** Envoie un message JSON à une connexion si elle est ouverte. */
  const sendTo = (conn, msg) => {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
  };

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const sessionId = (url.searchParams.get('session') || 'default').slice(0, 64);
    const name = (url.searchParams.get('name') || 'Joueur').slice(0, 32);
    const role = url.searchParams.get('role') === 'host' ? 'host' : 'client';

    let room = rooms.get(sessionId);
    if (!room) {
      room = new Map();
      rooms.set(sessionId, room);
    }
    if (room.size >= MAX_JOUEURS_PAR_SALON) {
      stats.rejected++;
      log(`[!] salon « ${sessionId} » complet — ${name} refusé`);
      ws.send(JSON.stringify({ t: 'rejected', reason: 'Session complète (2 joueurs maximum)' }));
      ws.close();
      return;
    }

    // Attribution de l'identifiant joueur par le serveur.
    const id = `p${nextPlayerNumber++}`;
    const conn = {
      id,
      name,
      role,
      sessionId,
      ws,
      missedPongs: 0, // heartbeat : pongs consécutifs restés sans réponse
      lastSeen: Date.now(), // timeout applicatif : chaque message reçu
      cleanLeave: false, // true si un « bye » volontaire a été relayé
    };
    room.set(id, conn);
    stats.connections++;
    log(`[+] ${name} (${role}) rejoint « ${sessionId} » en ${id} — ${room.size}/${MAX_JOUEURS_PAR_SALON}`);
    ws.send(JSON.stringify({ t: 'assigned', id, session: sessionId }));

    ws.on('pong', () => {
      conn.missedPongs = 0;
      stats.pongsReceived++;
    });

    ws.on('message', (data) => {
      conn.lastSeen = Date.now();
      conn.missedPongs = 0; // toute activité applicative prouve aussi la vie
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return; // message non JSON : ignoré
      }
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
      // Le serveur garantit l'identité de l'expéditeur (anti-usurpation).
      msg.from = conn.id;
      if (msg.t === 'bye') conn.cleanLeave = true;
      // Relais vers les AUTRES pairs du salon — protocole Coop.ts inchangé.
      for (const other of room.values()) {
        if (other === conn) continue;
        if (other.ws.readyState === WebSocket.OPEN) {
          other.ws.send(JSON.stringify(msg));
          stats.messagesRelayed++;
        }
      }
    });

    ws.on('close', () => {
      room.delete(id);
      if (room.size === 0) rooms.delete(sessionId);
      log(`[-] ${name} (${id}) quitte « ${sessionId} » — ${room.size} restant(s)`);
      // Départ intempestif (pas de « bye » reçu) : on synthétise un « bye»
      // au nom du parti pour le ou les pairs restants. Un départ volontaire
      // a déjà été relayé : pas de double notification.
      if (!conn.cleanLeave) {
        for (const other of room.values()) sendTo(other, { t: 'bye', from: id, name });
      }
    });
    ws.on('error', () => {
      /* « close » suit toujours : rien à faire ici */
    });
  });

  // Heartbeat ping/pong : la connexion n'est terminée qu'après
  // PONGS_MANQUS_MAX tours consécutifs sans pong (tolérance aux retards) ;
  // chaque pong ou message reçu réinitialise le compteur.
  const heartbeatTimer = setInterval(() => {
    for (const room of rooms.values()) {
      for (const conn of room.values()) {
        if (conn.missedPongs >= PONGS_MANQUS_MAX) {
          log(`[!] ${conn.name} (${conn.id}) ne répond plus au heartbeat — déconnecté`);
          conn.ws.terminate();
          continue;
        }
        conn.missedPongs++;
        conn.ws.ping();
        stats.pingsSent++;
      }
    }
  }, heartbeatMs);

  // Timeout applicatif : client muet trop longtemps -> déconnexion (le
  // « bye » synthétisé partira à la fermeture de la socket).
  const timeoutTimer = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      for (const conn of room.values()) {
        if (now - conn.lastSeen > clientTimeoutMs) {
          stats.timeouts++;
          log(`[t] ${conn.name} (${conn.id}) muet depuis > ${clientTimeoutMs} ms — déconnecté`);
          conn.ws.terminate();
        }
      }
    }
  }, Math.max(500, Math.floor(clientTimeoutMs / 2)));

  return {
    server,
    wss,
    rooms,
    stats,
    /** Démarre l'écoute ; résout le port réel (utile avec port 0). */
    listen(port = options.port ?? (Number(process.env.COOP_PORT) || DEFAULT_PORT)) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, () => {
          const actual = server.address().port;
          log(`serveur co-op WebSocket à l'écoute sur ws://localhost:${actual}`);
          resolve(actual);
        });
      });
    },
    /** Arrêt propre : timers coupés, sockets terminées, serveur refermé. */
    async close() {
      clearInterval(heartbeatTimer);
      clearInterval(timeoutTimer);
      for (const room of rooms.values()) {
        for (const conn of room.values()) {
          try {
            conn.ws.terminate(); // fermeture immédiate, sans handshake
          } catch {
            /* ignore */
          }
        }
      }
      rooms.clear();
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
    },
    /** État de debug (tests headless) : salons, joueurs, compteurs. */
    getDebugState() {
      return {
        rooms: [...rooms.entries()].map(([session, room]) => ({
          session,
          players: [...room.values()].map((c) => ({ id: c.id, name: c.name, role: c.role })),
        })),
        stats: { ...stats },
      };
    },
  };
}

// Exécution directe : `node server/coop.mjs [port]` (ou `npm run coop`).
const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const portArg = Number(process.argv[2]);
  const coop = createCoopServer({
    port: Number.isInteger(portArg) && portArg > 0 ? portArg : undefined,
  });
  const port = await coop.listen();
  console.log(`[coop] Prêt : ws://localhost:${port} — hôte autoritaire, relais seul (voir README).`);
  const shutdown = async () => {
    console.log('\n[coop] Arrêt…');
    await coop.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
