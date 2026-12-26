# Tests headless

Harnais Puppeteer-core + Chrome pour tester le jeu sans souris ni clavier réels.

```bash
npm run dev -- --port 5173 --strictPort   # une instance pour toute la campagne
node tests/smoke.cjs                      # les deux maps démarrent, sans erreur console
node tests/lod.cjs                        # drones instanciés + LOD zombies (phase 4)
node tests/arsenal.cjs                    # switch 1/2/molette, reload par arme, mêlée V (phase 5)
node tests/daynight.cjs                   # cycle jour/nuit, bonus PV nuit, option persistée (phase 7)
node tests/coop.cjs                       # co-op 2 onglets BroadcastChannel : appariement, avatar, réplication (phase 8)
node tests/coop-ws.cjs                    # co-op inter-machines via serveur WebSocket : 2 navigateurs séparés (phase 8 suite)
node tests/coop-reconnect.cjs             # robustesse co-op : reconnexion auto + reprise de session + répliques skinnées
node tests/diag.cjs "?map=romaniargues"   # captures + backend + erreurs pour des URLs données
```

- `tests/coop.cjs` ouvre **deux onglets dans le même navigateur** (`launchBrowser` +
  `openPage` du harnais) : `?coop=host&coopSession=…` et `?coop=join&coopSession=…`.
  En rendu logiciel, il suspend la boucle de rendu des pages inactives
  (`debugSetRenderPaused`) pour ne pas saturer le CPU — les timers réseau
  BroadcastChannel continuent de tourner.

- `tests/coop-ws.cjs` démarre **le serveur `server/coop.mjs` sur un port
  éphémère** (heartbeat et timeout raccourcis pour le test), puis ouvre
  **deux navigateurs Chrome séparés** (hôte + client pointant vers
  `?coop=…&server=ws://localhost:PORT`) : BroadcastChannel ne franchit pas
  les processus, l'appariement prouve donc le transport WebSocket. Vérifie
  aussi les identifiants attribués par le serveur, le heartbeat ping/pong,
  la déconnexion propre (bye synthétisé) et le timeout d'un client muet
  (client WS brut `ws`), puis **referme le serveur**.

- `tests/coop-reconnect.cjs` (robustesse co-op) a **deux volets** sur un
  même serveur éphémère. Volet A, clients WebSocket **bruts** en Node :
  coupure → identifiant au cimetière + bye synthétisé, reconnexion
  `?resume=` → même identifiant ressuscité, réclamation de l'id d'une
  connexion encore ouverte → remplacement propre (old socket notifiée
  `replaced`, aucun doublon). Volet B, deux pages Puppeteer : coupure de
  la socket client **pilotée depuis le serveur** (`conn.ws.terminate()` via
  `coopServer.rooms`), puis vérification de la reconnexion **automatique**
  côté client (backoff, HUD « reconnexion… » via MutationObserver sur
  `#coop-notice`, même `peerId`, marqueur `window.__marker` prouvant
  l'absence de rechargement), du re-pairage sans avatar fantôme
  (`avatarGroupsInScene === 1`), de la reprise des snapshots (même id de
  zombie répliqué) et de la **réplique skinnée** (`kind: 'skinned'`,
  `tris > 10000`, clip rejoué) — pas une capsule.

- `tests/harness.cjs` : `openGame(query, options)` → `{ start, state, eval, renderInfo, fps, shot, hold, close, errors }`.
  Force `?renderer=webgl` par défaut (`options.renderer === false` pour essayer WebGPU).
- Captures dans `.cache/shots/` (dossier gitignoré, ne pas committer).
- Le mode `noLock` s'active tout seul sous Puppeteer (`navigator.webdriver`) : la vraie souris n'est jamais capturée.

## Ce que ce poste permet (sondes du 2026-12-25, Chrome headless sous Linux)

- **WebGPU inutilisable en headless ici** : flags Vulkan → adaptateur nul ; SwiftShader →
  « Instance dropped in popErrorScope » et écran noir. Le chemin WebGPU n'est donc **pas
  vérifié** par ces tests ; à contrôler dans un vrai navigateur.
- **WebGL2 matériel impossible en headless ici** : `--use-angle=vulkan`, `--use-gl=desktop`,
  `--use-angle=gl` donnent tous `getContext('webgl2') === null`.
- Seul rendu fiable : **SwiftShader** (logiciel), ~2-4 fps en 1024 × 576.

Conséquences pour écrire un test :

1. Piloter **`window.__game.getDebugState()`** et les `debug*` (`debugTeleport`, `debugAimAt`,
   `debugFireOnce`, `debugSpawnZombie`, `debugKillAllZombies`, `debugFreezeZombies`,
   `debugSetTimeScale`), jamais le temps réel ni le FPS.
2. Le FPS mesuré ici n'a **aucune valeur** pour la performance réelle : utiliser les
   draw calls / triangles de `renderInfo()` comme indicateurs, et faire mesurer le FPS
   dans un vrai navigateur.
3. Attendre des états (`waitForFunction` sur `getDebugState()`) plutôt que des durées fixes.
