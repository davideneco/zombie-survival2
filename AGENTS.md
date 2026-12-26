# AGENTS.md — FPS Survival Zombie (navigateur)

Brief de projet chargé automatiquement par Vibe dans chaque nouvelle session
de ce dossier. Le mettre à jour quand l'état du projet change significativement.

## Projet

Démo FPS **survival zombie type COD Zombies**, jouable dans le navigateur,
dans des lieux inspirés du monde réel (première map visée : **ferme isolée**,
ambiance nocturne). Mode : solo, vagues infinies. Exigence utilisateur :
photoréalisme (pas de style low-poly « Roblox »).
Dossier : `D:\AI\Jeux FPS realiste`. **Répondre à l'utilisateur en français.**

## Stack

- TypeScript strict + Three.js r188 (`three/webgpu`, WebGPURenderer, fallback
  WebGL2 automatique) + Vite.
- Post-processing TSL : GTAO + TRAA (+ bloom, vignette).
- Assets visuels : **uniquement CC0/CC-BY** (Poly Haven, Poly Pizza,
  Vinish.Dev, Rikindle3D). **Ne jamais ripper des assets de jeux commerciaux**
  (ex. World of Guns : refus acté) — proposer des alternatives licenciées
  (Sketchfab CC-BY, packs royalty-free).
- Données géographiques : **OpenStreetMap ODbL** et **IGN Licence Ouverte
  2.0**, avec crédits dans `README.md` et `public/assets/maps/ATTRIBUTION.md`.
- Audio : **en pause** selon l'utilisateur — ne pas y toucher sans demande
  explicite.

## Commandes

- Dev : `npm run dev -- --port 5173 --strictPort` → http://localhost:5173
- Build : `npm run build` (tsc strict + vite build)
- Tests headless : `node tests/smoke.cjs`, harnais `tests/harness.cjs`
  (Puppeteer-core + Chrome, voir `tests/LISEZMOI.md`). Sur ce poste le rendu
  headless est **logiciel** (~3 fps) et WebGPU n'y fonctionne pas : forcer
  `?renderer=webgl`, piloter `getDebugState()`, ne pas mesurer le FPS.
  Le rendu software tourne à ~1 fps : **piloter les tests sur
  `window.__game.getDebugState()`, jamais sur le temps réel.**
  APIs de debug : `debugTeleport`, `debugAimAt`, `debugFireOnce`,
  `debugSpawnZombie`, `debugKillAllZombies`, `debugFreezeZombies`,
  `debugSetTimeScale` (accélère le temps de jeu pour les tests),
  `debugSetTimeOfDay(hours)` / `debugSetNight(bool)` (cycle jour/nuit,
  phase 7 — snap déterministe).
  Les tests ne capturent **jamais** la vraie souris (mode `noLock`
  automatique via `navigator.webdriver`).

## Architecture (data-driven)

- `src/weapon/WeaponConfig.ts` : `WEAPONS` — nouvelle arme = 1 entrée + 1 GLB.
- `src/game/ZombieConfig.ts` : `ZOMBIES` + `waveParams()` — nouveau zombie =
  1 entrée + 1 GLB (clips, `hitZones` tête ×2,5 / torse ×1 / jambes ×0,75,
  `walkClipSpeed`/`runClipSpeed` pour l'anti foot-sliding, `spawnDuration`).
  Zombie principal : **`ZOMBIES.infected`** / `zombie_infected` (Rikindle3D
  CC0, 24 046 tris, 11 clips) dans `Game.ts` ; `ZOMBIES.walker` est conservé
  pour comparaison/revert. Morsure = `Attack3`, spawn = `Scream`.
- `src/game/ZombieManager.ts` : spawn en **sortie de terre** (clip Scream +
  gerbe de poussière), IA poursuite, attaque à windup (Attack/Bite alternés),
  stagger + knockback, mort directionnelle + glissement + ensevelissement,
  vagues pilotées, hitbox à zones (raycast sur capsules invisibles, pas le
  skinned mesh : 24k tris pour infected, ~83k pour Walker).
- `src/game/Pickups.ts` : caisses de munitions (+60 reserve) et medkits
  (+40 PV) à ramasser, respawn différé.
- `src/world/Level.ts` : arène historique + interface commune de map (sol,
  départ, spawns, pickups, limites) ; les défauts préservent l’arène et ses tests.
- `src/world/RomaniarguesLevel.ts` + `public/assets/maps/romaniargues.json` :
  prototype 800 × 800 m data-driven (47 bâtiments OSM, routes, MNT IGN 25 × 25,
  végétation, colliders). Nouvelle map = JSON + classe de niveau + entrée dans
  le sélecteur ; `getGroundHeight()` doit rester identique aux triangles rendus.
- `src/player/Player.ts` : collisions AABB robustes (skin 2 cm, prev-checks,
  substeps 20 cm, intégration/sol bornés à 50 ms, empreinte et garde-fous de
  pente sur MNT) — ne pas réintroduire `intersectsBox` nu.
- `src/core/Game.ts` : états menu/playing/paused/dead, boucle de vagues
  (intermission 5 s, bonus ×50), timer 60 s supprimé (mort = seule fin),
  `window.__game` pour les tests. `/` charge l’arène ; `/?map=romaniargues`
  charge le prototype géographique sans télécharger son JSON en mode arène.
- `src/world/assets.ts` : chargement assets ; PBR 1K embarqué pour
  `zombie_infected` (`flipY=false`) + override des textures Walker améliorées
  (`applyZombieTextureOverrides`).

## État d'avancement (voir `git log` pour le détail)

- ✅ Phase 1 : vertical slice zombie (M4 complète, zombie Walker Vinish.Dev
  CC BY 4.0, santé/mort/rejouer).
- ✅ Phase 2 : vagues croissantes, HUD de vague, pickups, économie de
  munitions (reserve de départ à moitié).
- ✅ Hitbox à zones (tête ×2,5, marqueur doré), textures zombie upscale 2× +
  unsharp mask, animations (anti foot-sliding, spawn sortie de terre,
  désync, lean, mort avec impact).
- ✅ Zombie principal **Male City Zombie** (Rikindle3D CC0) intégré à la place
  du Walker, ancien asset conservé. GLB validé dans le jeu : 24 046 tris,
  11 clips, PBR 1K, spawn/poursuite/attaque/mort, hitbox et vagues.
  Tests `verify_infected`, `verify_zombies`, `verify_zones`, `verify_waves` PASS.
- ✅ Phase 3 : IA & navigation — `src/game/NavGrid.ts` (grille construite depuis
  les colliders, A* 8 directions sans coupe de coin, lissage par ligne de vue,
  `hasLineOfSight`) + poursuite pilotée dans `ZombieManager.steering()`
  (direct si ligne de vue, sinon waypoints recalculés toutes les 0,7-1,3 s).
  Tests `node tests/nav.cjs` et `node tests/nav.cjs "?map=romaniargues"` (11/11).
  Reste de la phase 3 : audio positionnel (audio gelé par l'utilisateur).
- ⬜ Phase 4 : horde & perf — broadphase de colliders livrée (commit dédié) ;
  **perf de rendu livrée** (props simplifiés + instanciés, murs d'intérieurs
  allégés : arène 1,35 M → 423k tris/frame, voir README « Performance de
  rendu »). **Drones instanciés** (42 meshes → 6 InstancedMesh, 106-120 → 18
  calls/frame) et **LOD zombies** (hystérésis 45/35 m, 24k → 4,8k tris au loin,
  soudure `mergeVertices` préalable indispensable) livrés — test
  `node tests/lod.cjs` (4/4). Reste : MNT 129².
- ✅ Phase 5 : arsenal — `src/weapon/Arsenal.ts` (une `Weapon` par entrée de
  `WEAPONS`, switch 1/2/molette avec transition Lower/Raise, munitions et
  reload conservés par arme, HUD nom + munitions resynchronisé) +
  `src/weapon/Melee.ts` (touche V, couteau procédural, 55 dégâts à 2,2 m via
  les hitbox existantes, cooldown, sans munitions). Seconde arme : **pistolet
  9mm procédural** (`src/weapon/ProceduralModels.ts`, champ `procedural` de
  `WeaponConfig` — aucun GLB, matériaux existants réutilisés). Config
  viewmodel : `reloadMagDrop` + `hipRotation` (défauts = M4 inchangée).
  Audio gelé : profil `pistol` existant réutilisé ; pas de son de couteau
  (documenté dans Melee.ts). Test `node tests/arsenal.cjs` (7/7).
- 🟡 Phase 6 (en cours) : **intérieurs visitables** — `src/world/interiors.ts`
  génère coquille (porte + fenêtres), cloisons découpées au polygone, sol, toit
  et colliders ; MNT suréchantillonné 129² avec plate-forme par bâtiment ;
  `getGroundHeight` tient compte des planchers. 41/47 bâtiments visitables,
  test `node tests/interiors.cjs` (7/7 : dont traversée de porte à pied).
  Détail des rues livré : `buildStreetDetail()` dans `RomaniarguesLevel.ts`
  (mobilier urbain procédural déterministe fusionné, +1 draw call, 279k → 361k
  tris menu caméra fixe). Restent : mobilier intérieur dense, éclairage, perf.
- 🟡 Phase 6 : **prototype Romaniargues 800 × 800 m jouable et sélectionnable**
  (47 bâtiments OSM ODbL, MNT IGN, routes, spawns, pickups, collisions terrain) ;
  l’arène historique reste la map par défaut. Restent à faire : intérieurs et
  hauteurs réelles, relations multipolygon, pathfinding portes/seuils, spawns
  par les fenêtres, props/HDRI campagne, ambiance nocturne et photoréalisme.
- ✅ Phase 7 : ambiance & polish — `src/core/DayNight.ts` (`DayNightCycle`) :
  cycle jour/nuit jouable sur une **journée de 14 min réelles** (départ 16 h,
  fondus aube/crépuscule), horloge discrète `#clock` sous le score, option
  menu/pause **Auto / Jour / Nuit** (sélecteur `#daynight-selector`,
  persistance `localStorage` `fps-zombie-daynight`, transitions fondues
  ~1,5 s). Ambiance par map dans `Level.ambience` (`LevelAmbience`) :
  exposition, `environmentIntensity`, `backgroundIntensity`, soleil/lune
  (même directional light), hémisphère (ajoutée à l'arène) et fog resserré
  la nuit ; `Level.applyNightFactor(f)` + surcharge Romaniargues (lampes
  émissives boostées la nuit, aucune nouvelle lumière). Nuit plus dangereuse :
  `ZombieManager.healthBonus` = +10 % PV à nuit noire. Debug déterministe :
  `debugSetTimeOfDay(hours)`, `debugSetNight(bool)`,
  `getDebugState().daynight`. Test `node tests/daynight.cjs` (11/11, captures
  jour/nuit comparées par luminance sur les deux maps). Polish existant
  vérifié : damage flash, indicateur/fin de vague, écran de mort + REJOUER.
- 🟡 Phase 8 : **co-op 2 joueurs même navigateur (première version)** —
  `src/core/Coop.ts` (`CoopSession`) : deux onglets de localhost:5173 reliés
  par **BroadcastChannel** (`?coop=host` / `?coop=join`, session partagée via
  `coopSession`, nom via `coopName`). L'**hôte simule seul les zombies**
  (IA, vagues, dégâts — autorité) et diffuse positions/états 10 Hz ; le
  client affiche des capsules répliquées sans IA locale et lui délègue ses
  tirs (résolution autoritaire côté hôte, `ZombieManager.resolveRemoteShot`).
  Avatar distant = capsule + nom (sprite canvas) ; tirs signalés des deux
  côtés (hook `Weapon.onShot`) ; zombie de l'hôte qui frappe le client →
  message `playerDamage`, accusé `damaged` qui remonte la santé à l'hôte ;
  déconnexion propre (bye + timeout 3 s, avatar retiré, message HUD
  `#coop-notice`). Solo strictement inchangé sans paramètre `coop`
  (`getDebugState().coop === null`). Debug : `getDebugState().coop`
  (rôle, pair, répliques, compteurs), `debugCoopDisconnect()`,
  `debugSetRenderPaused(bool)` (tests multi-onglets en rendu logiciel).
  Test `node tests/coop.cjs` (16 checks, deux pages Puppeteer).
  **Phase 8 suite — serveur WebSocket dédié** (`server/coop.mjs`, Node + `ws`,
  script `npm run coop`, port 8787 défaut/COOP_PORT) : salons de session,
  identifiants joueur attribués par le serveur, relais du protocole Coop.ts
  entre pairs, bye synthétisé à toute déconnexion, heartbeat ping/pong +
  timeout applicatif. Côté client, transport WebSocket sélectionnable par
  `?coop=host&server=ws://…` (constante `DEFAULT_COOP_SERVER_URL`, valeur
  vide = défaut) ; **BroadcastChannel reste le défaut sans `server`**.
  Modèle toujours **hôte-autoritaire** : le serveur relaie, ne simule pas
  les zombies (prochaine étape : simulation autoritaire côté serveur).
  Test `node tests/coop-ws.cjs` (deux pages Puppeteer pointant vers un
  serveur de test éphémère, refermé à la fin).
- ✅ Phase 8 **robustesse** — **reconnexion automatique** (WebSocket
  uniquement) : backoff exponentiel plafonné 0,5 s → 8 s, 10 essais par
  défaut configurable (`?coopRetryMax=`, options `reconnect` de
  `CoopSession`), HUD persistant « Reconnexion… » (`Hud.coopStatus`) ;
  reprise de session côté serveur (`?resume=<ancienId>`) : même identifiant
  ressuscité depuis le cimetière du salon (`resumeWindowMs` 60 s) ou
  remplacement propre d'une vieille socket (message `replaced`, garde
  anti-course) — pas de fantôme. **Réplication visuelle skinnée** : le
  client clone le même GLB que l'hôte (SkeletonUtils) et rejoue les
  snapshots 10 Hz — positions/rotations interpolées (damp + angle plus
  court chemin), clip répliqué par son nom (champ `anim` du snapshot),
  PV suivis ; hitbox cosmétique invisible pour le raycast client, repli
  capsule si le prototype manque. Limites documentées : phase dans le clip
  non synchronisée, timeScale locomotion estimé depuis les deltas,
  même clip d'action enchaîné non rejoué, pas de LOD sur les répliques.
  **Limites v1 restantes** : 2 joueurs max, mêlée non répliquée,
  drones/pickups locaux, si l'hôte meurt la simulation s'arrête.
  Test `node tests/coop-reconnect.cjs` (volet A serveur en clients WS
  bruts + volet B navigateur : coupure pilotée, reconnexion auto, reprise
  du même id sans rechargement, réplique skinnée prouvée par `tris`).
  **Prochaine étape** : simulation autoritaire des zombies côté serveur.
- ⬜ Phase 9 : méta.

## Conventions

- Commits en français, signature « Generated by Mistral Vibe » +
  Co-Authored-By.
- `README.md` documente architecture, pièges rencontrés et crédits assets —
  **le mettre à jour à chaque changement notable** (crédits CC-BY obligatoires).
- Ne pas casser les tests existants (`tests/*.cjs`) ; ajouter des
  assertions pour chaque nouveau comportement.
- **Ne pas lancer/relancer automatiquement le serveur dev/preview en fin de
  tâche** (consigne utilisateur). Pour les tests navigateur, utiliser un serveur
  déjà actif ou demander avant d'en démarrer **une seule instance pour toute la
  campagne**, puis l'arrêter. Relance manuelle Windows possible sur demande via
  PowerShell `Start-Process npm.cmd`.
