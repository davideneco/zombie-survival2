# FPS Photoréaliste — Démo navigateur (Three.js r188 · WebGPU + TSL + TRAA)

Démo de FPS survival zombie jouable dans le navigateur : **WebGPURenderer**
(fallback WebGL2 automatique), post-processing **TSL** avec **GTAO temporel**
débruité par **TRAA**, matériaux PBR **scannés**, **modèles glTF/GLB**
(Poly Haven + Poly Pizza + Vinish.Dev + Rikindle3D, CC0/CC-BY), éclairage **HDRI réel**,
**système d'arme data-driven avec reload animé** (chargeur, culasse,
poignée de culasse), **zombies animés en vagues** (IA poursuite/attaque,
hitbox à zones) et **audio procédural réaliste** (détonation en
couches + réverbération à convolution).

## Lancer la démo

```bash
npm install
npm run dev      # serveur de dev (http://localhost:5173)
npm run build    # typecheck strict + build de production dans dist/
npm run preview  # servir le build de production
```

Les assets (~37 Mo) sont versionnés dans `public/assets/` — aucun
téléchargement requis au build.

## Contrôles

| Action | Touche |
|---|---|
| Se déplacer | ZQSD / WASD |
| Viser | Souris (pointer lock) |
| Tirer | Clic gauche (automatique) |
| Visée ADS | Clic droit |
| Recharger | R |
| Changer d'arme | 1 / 2 ou molette |
| Mêlée (couteau) | V |
| Sprinter | Shift |
| Sauter | Espace |
| Pause | Échap |

But : **survivre aux vagues de zombies** le plus longtemps possible
(vague 1 = 3 zombies, +2 par vague, difficulté croissante plafonnée ;
100 pts par kill + bonus de vague ; caisses de munitions +60 reserve et
medkits +40 PV à ramasser dans l'arène ; headshots ×2,5). La partie ne
se termine que par la mort du joueur.

## Maps et prototype Romaniargues

Le sélecteur du menu propose deux maps ; le choix recharge la page pour ne pas
détruire le renderer :

- `/` : **Arène** historique de 80 × 80 m, toujours chargée par défaut et sans
  téléchargement du JSON géographique.
- `/?map=romaniargues` : **Romaniargues** (Allanche, Cantal), prototype de
  **800 × 800 m** avec 47 bâtiments OSM, routes, cours d’eau, arbres, relief IGN,
  18 spawns et 10 points de pickups.

`src/world/RomaniarguesLevel.ts` consomme `public/assets/maps/romaniargues.json`.
Le niveau expose au joueur et aux zombies la hauteur du sol, le départ, les
spawns et les limites ; `Level` conserve les valeurs historiques de l’arène.
Le MNT est échantillonné sur les **mêmes triangles que le mesh**, avec intégration
physique bornée à 50 ms et garde-fous de pente. Les sources et licences détaillées
sont dans [`public/assets/maps/ATTRIBUTION.md`](public/assets/maps/ATTRIBUTION.md).

**Limites du prototype** : graybox, bâtiments pleins sans intérieurs, hauteurs
non taguées estimées, colliders AABB, relations multipolygon OSM non importées,
IA directe sans pathfinding/LOS complet et végétation simplifiée. L’ambiance
nocturne et le photoréalisme de la Phase 6 restent à faire.

## Zombie principal : Male City Zombie

`Game.ts` utilise **`ZOMBIES.infected`** et le modèle `zombie_infected`
(**Rikindle3D — CC0**). L’ancien `ZOMBIES.walker` et son GLB Vinish sont
conservés pour comparaison ou retour arrière.

- **24 046 triangles**, hauteur normalisée à **1,80 m** par `ZombieManager`.
- **6 textures 1K embarquées** : BaseColor, Normal et ORM pour le corps et
  les vêtements ; matériau neutre pour les petits éléments du visage.
- **11 clips** : `Idle`, `Idle2`, `Walk`, `WalkSlow`, `Run`, `Attack`,
  `Attack2`, `Attack3`, `Hit`, `Death`, `Scream`.
- Mapping actif : marche `Walk`, course `Run`, attaque `Attack`, morsure
  `Attack3`, impact `Hit`, mort `Death`, spawn `Scream`. Les autres clips
  restent disponibles pour varier les comportements.

Conversion FBX → GLB documentée pour la maintenance : les tracks des clips
`mixamorig…` sont renommés vers les os `CityDeadOutfit…` du mesh,
`trimAnimationClips=true` évite les durées faussées, et les textures utilisent
**`flipY=false`**. Le GLB conserve l’échelle FBX brute pour que la
normalisation du manager reste correcte. Les clips sont in-place
(`root.position` statique) ; les vitesses `walkClipSpeed`/`runClipSpeed`
restent à affiner visuellement par modèle.

## Système d'arme data-driven

Ajouter une arme = **une entrée de config + un modèle GLB** :

1. Placer le GLB dans `public/assets/models/<id>/` et le déclarer dans
   `GLB_MODELS` (`src/world/assets.ts`).
2. Ajouter une entrée dans `WEAPONS` (`src/weapon/WeaponConfig.ts`) :
   dégâts, cadence, chargeur, durations, positions hip/ADS, recul,
   dispersion, profil sonore.
3. C'est tout — `WeaponRig` normalise le modèle (canon → -Z, échelle,
   centrage, bouche du canon calculée depuis la bbox) et `Weapon`
   anime les pièces trouvées **par nom** dans le GLB :
   `Mag`, `Bolt`, `ChargingHandle`, `Trigger`, `Front`.

Pour des animations de pièces, le GLB doit contenir ces nœuds séparés
(le modèle M4 actuel les a tous). Sans nœud `Mag`/`Bolt`, l'arme
fonctionne mais sans animation de pièces.

### Timeline de reload (pilotée par `reloadDuration`)

| Phase | Animation | Son |
|---|---|---|
| 0.00–0.18 | arme qui bascule (pose reload : canon plonge, puits face caméra) | — |
| 0.15 | — | clic de déverrouillage |
| 0.18–0.40 | **le chargeur tombe** (accélération gravitaire) | frottement descendant |
| 0.40–0.46 | chargeur invisible (nouveau sort de la poche) | — |
| 0.46–0.72 | **le nouveau chargeur remonte** dans le puits (ease-out) | — |
| 0.72–0.80 | claquement de mise en place (overshoot) | thunk grave + claquement |
| 0.80–1.00 | **poignée de culasse tirée puis relâchée**, la culasse suit | raclement + double clac |

La **culasse cycle aussi à chaque tir** (liée au ressort de recul) et
**reste ouverte** (bolt hold-open) quand le chargeur est vide.

## Architecture

```
src/
├── core/
│   ├── Game.ts        # WebGPURenderer, HDRI, états, boucle, light rig viewmodel
│   │                  #   (key/rim/fill sur layer 1), getDebugState() via window.__game
│   ├── PostFX.ts      # pipeline TSL : pre-pass MRT (normales + vélocité), TRAA,
│   │                  #   GTAO temporel via builtinAOContext, bloom, vignette
│   ├── Input.ts       # clavier/souris, pointer lock, appuis "lattchés"
│   │                  #   (consumePressed/consumeClick — jamais perdus à bas fps)
│   └── types/         # three-tsl.d.ts : augmentation de types (const velocity)
├── world/
│   ├── assets.ts      # chargement textures PBR + HDRI + modèles, préparation
│   │                  #   matériaux (ombres, anisotropie, PBR arme/drone)
│   ├── Level.ts       # arène + interface commune (sol, départ, spawns, bounds)
│   ├── RomaniarguesLevel.ts # map OSM/IGN 800 m : MNT triangulé, bâti, routes,
│   │                  #   colliders, végétation et raycast de vérification
│   ├── geometry.ts    # boxUV (densité de texels), ensureUV1 (aoMap),
│   │                  #   boxProjectUV (UV box-projetés pour GLB sans UV)
│   └── textures.ts    # sprites procéduraux (étincelles, flash de bouche)
├── player/            # Player.ts : contrôleur FPS (collisions AABB par
│                      #   axes : skin, prev-checks, substeps, sonde de sol)
├── weapon/
│   ├── WeaponConfig.ts # WEAPONS : config data-driven de chaque arme
│   ├── WeaponRig.ts    # normalisation GLB + pièces animables par nom +
│   │                   #   conversion d'offsets viewmodel → espace local +
│   │                   #   baking d'UV box-projetés (textures scannées)
│   ├── Weapon.ts       # tir hitscan, recul, ADS, timeline de reload animée,
│   │                   #   culasse (cycle au tir + hold-open à vide), layer 1
│   └── Effects.ts      # traceurs, particules (quads instanciés), décals
├── game/              # Targets.ts : drones quadcopter (rotors animés)
│                      # ZombieManager.ts + ZombieConfig.ts : zombies
│                      #   (spawn piloté par vagues, poursuite, attaque à
│                      #   windup, stagger, anim de mort, hitbox à zones
│                      #   tête/torse/jambes ×2,5/×1/×0,75) + waveParams()
│                      # Pickups.ts : caisses de munitions (+60 reserve) et
│                      #   medkits (+40 PV) à ramasser, respawn différé
├── audio/
│   └── AudioEngine.ts # détonation en couches + réverb à convolution (IR générée)
│                      #   + reloadSequence synchronisé avec la timeline
├── ui/                # Hud.ts : HUD DOM
├── main.ts            # boot async : assets → Game.create() → window.__game
└── style.css

public/assets/
├── textures/<id>/     # diff.jpg, nor_gl.jpg, arm.jpg
├── hdri/              # kloofendal_48d_partly_cloudy_puresky_1k.hdr
├── maps/              # romaniargues.json + ATTRIBUTION.md (OSM ODbL + IGN)
└── models/
    ├── <id>/          # props glTF Poly Haven
    ├── weapon_m4/     # M4 Carbine GLB à pièces nommées (AdamKokrito, CC-BY 3.0)
    ├── drone_quad/    # quadcopter GLB (NateGazzard, CC-BY 3.0)
    ├── zombie_walker/ # Walker Vinish.Dev, CC BY 4.0
    └── zombie_infected/ # Male City Zombie Rikindle3D, CC0
```

## Audio procédural réaliste

- **Détonation en couches** : crack supersonique (highpass 2.8 kHz),
  corps (bandpass 900 Hz), thump grave (sine 170→48 Hz), mécanisme de
  culasse (clic retardé), slap-back d'arène (écho lowpass retardé 190 ms).
- **Réverbération à convolution** : réponse impulsionnelle générée
  (bruit à décroissance exponentielle + premières réflexions des murs),
  send dosé par profil d'arme (`rifle` / `pistol` / `shotgun`).
- **reloadSequence(duration)** : sons planifiés aux mêmes phases que
  la timeline d'animation (déverrouillage, sortie, thunk d'insertion,
  claquement, traction + double clac de la poignée de culasse).
- Profils data-driven dans `PROFILES` — ajouter une famille d'arme =
  ajouter un profil.

## Réalisme de l'arme (viewmodel)

- **Albedo contrôlé + maps de détail scannées** : le diffuse du scan métal
  (`metal_plate_02`) étant un acier rouillé très sombre, l'arme utilise une
  teinte maîtrisée par pièce (acier bleui `Primary`, polymère `Secondary`,
  métal usé clair `Highlight`) + **normal map et roughness map du scan**
  pour les rayures et l'usure. C'est la recette classique du métal usé en
  jeu vidéo.
- **UV box-projetés bakés** (`boxProjectUV`) : le GLB n'a pas d'UV
  exploitables ; pour chaque sommet on projette la position sur le plan
  perpendiculaire à l'axe dominant de la normale (tuile de 12 cm, en
  mètres dans l'espace du rig). Les UV suivent les pièces animées.
- **Light rig viewmodel sur layer 1** : key light chaude + rim light
  froide (directionnelles parentées à la caméra, cibles aussi parentées)
  + fill ponctuel. Les lumières sont sur `layers.set(1)` et seuls les
  meshes de l'arme ont le layer 1 activé → l'arme est éclairée comme en
  studio **sans affecter le niveau**. Les réflexions HDRI s'appliquent
  en plus (environnement non filtré par layers).

## Pièges rencontrés (documentés pour la maintenance)

- **Double PMREM = environnement noir** : ne pas pré-filtrer le HDRI
  avant `scene.environment` (PMREM automatique côté nodes).
- **`antialias: true` sur le WebGPURenderer = conflit TRAA** : les
  `PassNode` héritent du sample count du renderer. Solution : pas
  d'`antialias` + `prePass.options.samples = 0` (l'AA vient du TRAA).
- **Points rendus en 1 pixel** (limitation WebGPU) : particules en
  `InstancedMesh` de quads billboardés.
- **Appuis clavier perdus à bas fps** : le polling par frame rate rate
  les appuis courts entre deux frames → appuis **lattchés** dans Input
  (`consumePressed` / `consumeClick`).
- **`PCFSoftShadowMap` supprimé** → `PCFShadowMap` ; **`Clock` déprécié**
  → `Timer` ; **const `velocity` absente des types** → augmentation de
  module (`src/types/three-tsl.d.ts`).
- **Pose de reload** : rotation.x **négative** = canon qui plonge ET
  puits de chargeur qui pivote vers le joueur (sinon le chargeur tombe
  hors champ).
- **`dt` clampé à 50 ms** : à très bas fps le temps de jeu ralentit —
  les tests headless pilotent les screenshots sur la progression réelle
  (`window.__game.getDebugState()`), pas sur le temps réel.
- **Collisions AABB : le contact franc n'est PAS une collision.**
  `Box3.intersectsBox` compte le toucher comme une intersection : un joueur
  snapé contre un mur "intersectait" encore le mur au frame suivant, et le
  résolution sur les autres axes le téléportait à l'extrémité du mur, à son
  sommet (6 m) ou sous le sol. Solutions dans `Player.ts` : chevauchement
  **strict** avec peau `SKIN` (2 cm), résolution uniquement si la position
  **précédente** était de ce côté de la surface, **substeps** de 20 cm max
  (anti-tunneling), tous les colliders testés (pas de `break`), et **sonde
  de sol** pour un contact stable sans micro-rebond.
- **Pas de transition CSS sur le réticule** : `--spread` et l'opacité sont
  mis à jour à chaque frame (valeurs déjà lissées côté JS via `adsT` /
  `spread`) ; une transition CSS redémarrerait en permanence et ferait
  lagger/gigoter les branches. Le fondu ADS est continu :
  `opacité = clamp(1 - adsT * 1.8, 0, 1)`, synchronisé avec la montée de
  l'arme.
- **Textures du zombie trop petites** : le GLB Vinish embarque des textures
  256-512 px très compressées (rendu flou de près). Pipeline d'amélioration
  (`.cache/extract_tex.cjs` + `.cache/enhance_tex.cjs`, canvas headless :
  upscale 2× + unsharp mask) → textures dans
  `public/assets/models/zombie_walker/tex/`, appliquées en override par nom
  de matériau dans `assets.ts` (`applyZombieTextureOverrides`, anisotropie
  16). Limite honnête : l'upscale nette l'image mais n'invente pas de
  détail — pour du photoréalisme il faudra un modèle source 2K/4K.
- **Animation des zombies** : locomotion synchronisée avec la vitesse réelle
  (`playLocomotion` : clip Walk/Run selon la vitesse + `timeScale =
  vitesse / walkClipSpeed|runClipSpeed`, anti foot-sliding) ; **spawn en
  sortie de terre** (état `spawning` : root sous le sol qui monte en
  ease-out + clip Scream calé sur la durée + gerbe de poussière
  `Effects.dirtBurst`) ; animations **désynchronisées** entre zombies
  (phase aléatoire + variance de timeScale) ; attaque alternée
  Attack/Bite ; penchement avant procedural en course ; mort avec
  glissement d'impact dans la direction du tir, clip Death accéléré ×1,35,
  cadavre qui s'enfonce dans le sol en fin de vie (plus de pop) ; coups non
  mortels avec knockback. Les vitesses naturelles des clips
  (`walkClipSpeed`/`runClipSpeed`) sont à ajuster par modèle dans
  `ZombieConfig` (les clips Vinish et infected sont in-place : root motion
  statique, à calibrer visuellement).

## Vérification headless (Puppeteer)

```bash
node tests/smoke.cjs           # les deux maps : démarrage, état, erreurs console, captures
node tests/diag.cjs "?map=romaniargues&ao=off"   # diagnostic libre (URLs en arguments)
```

Harnais et conventions dans [`tests/LISEZMOI.md`](tests/LISEZMOI.md). Les anciens scripts
`.cache/verify_*.cjs` n'étaient pas versionnés (dossier gitignoré) : ils sont remplacés par
`tests/`, à compléter au fil des phases. `?renderer=webgl` force le repli WebGL2.

Tests à reconstituer au fil des phases (ils existaient dans `.cache/`, non versionné) :
`weapon` (tir et reload animés), `collisions`, `health` (dégâts, mort, rejouer), `zombies`
(spawn, poursuite, attaque, mort), `infected` (asset, 24 046 tris, 11 clips), `zones`
(hitbox tête ×2,5 / torse ×1 / jambes ×0,75), `waves` (vagues, bonus, pickups) et
`romaniargues` (MNT, spawn, relief, limites).


> **Tests et temps de jeu** : le rendu software headless tourne à ~1 fps.
> `Game.debugSetTimeScale(n)` accélère le temps de jeu pour les tests
> (dt multiplié, plafonné à ×20) et `debugFreezeZombies(true)` fige l'IA
> pour des assertions déterministes.

> **Sécurité souris** : sous Puppeteer, `navigator.webdriver` est vrai →
> `Input` passe en mode `noLock` (lock simulé, `requestPointerLock` jamais
> appelé). Les tests headless ne peuvent donc **jamais capturer la vraie
> souris** de l'utilisateur. Förçable aussi avec `?nolock=1`.

## Crédits assets

- Textures, HDRI, props : [Poly Haven](https://polyhaven.com) — **CC0**
- Arme « M4 Carbine » (pièces nommées Mag/Bolt/ChargingHandle/…) :
  **AdamKokrito** — **CC-BY 3.0**, via
  [Poly Pizza](https://poly.pizza/m/vx8dQfkzNM) (archive Google Poly)
- Drone « Drone » : **NateGazzard** — **CC-BY 3.0**, via
  [Poly Pizza](https://poly.pizza/m/DNbUoMtG3H)
- Zombie « Walker » (riggé, 8 animations : Idle, Walk, Run, Attack, Bite,
  Hit, Death, Scream) : [Vinish.Dev](https://vinish.dev/free-3d-models/zombies) —
  **CC BY 4.0** (crédit requis, usage commercial autorisé)
- Zombie « Male City Zombie » (`zombie_infected`) : **Rikindle3D** — **CC0**,
  via [OpenGameArt](https://opengameart.org/content/male-city-zombie-ready-for-use-in-game-engines).
  Licence confirmée pour le mesh, les textures et les animations ; GLB réexporté
  avec Three.js (textures embarquées et tracks adaptés au squelette).
- Map Romaniargues : **© OpenStreetMap contributors**, **ODbL 1.0**, via
  [Geofabrik](https://download.geofabrik.de/europe/france/auvergne.html)
- Relief Romaniargues : **IGN — RGE ALTI®**, via la Géoplateforme,
  **Licence Ouverte 2.0**

## Navigation des zombies (phase 3)

`src/game/NavGrid.ts` construit une grille 2D depuis les colliders du niveau
(cellules bloquées = obstacles qui gênent un corps entre 0,45 m et 1,8 m au-dessus
du sol, gonflées du rayon du zombie). `ZombieManager.steering()` suit le joueur en
ligne droite quand la ligne de vue est libre, sinon un chemin **A\*** (8 directions,
sans coupe de coin) lissé par ligne de vue, recalculé toutes les 0,7-1,3 s ou quand
le joueur bouge de plus de 1,5 m. Les portes et passages restent donc franchissables
pour les zombies comme pour le joueur. Tests : `node tests/nav.cjs` (et avec
`"?map=romaniargues"`).

## Performance de rendu (phase 4)

Le coût de rendu se mesure en **draw calls / triangles de `renderer.info`** (le FPS
headless logiciel n'a pas de valeur). Une frame = 3 passages de scène (pre-passe MRT
des normales/vélocité pour GTAO+TRAA, passe scène, passe d'ombres) : le total
`renderer.info` vaut donc ~3× les triangles de la scène.

Optimisations appliquées (sans toucher à `public/assets/`) :

- **Props scannés optimisés au chargement** (`src/world/assets.ts`) : fusion des
  primitives par matériau (`mergeModelByMaterial`) puis simplification meshoptimizer
  (`simplifyGeometry`, UV/normales dans la métrique d'erreur) avec un budget par
  modèle (`PROP_SIMPLIFY`). Ex. barrière béton : 60 928 → ~6 100 tris. Plancher
  topologique mesuré sur `plastic_crate_01` : ~10 300 tris (scan en îlots
  déconnectés), atteint.
- **Props de l'arène instanciés** (`src/world/Level.ts`) : un `InstancedMesh` par
  modèle au lieu d'un clone par placement (77 meshes → 7). Même calcul de
  matrices/colliders que l'ancien clonage, appliqué à la géométrie simplifiée
  (écarts d'AABB ≤ 3 mm ; grilles de navigation inchangées, vérifié par les
  tests). Le raycast des tirs gère `instanceId` (`src/weapon/Weapon.ts`) pour
  orienter les decals d'impact.
- **Murs des intérieurs** (`src/world/interiors.ts`) : la découpe en panneaux de
  0,6 m ne sert plus qu'aux **colliders** (AABB des murs diagonaux) ; le rendu
  utilise une boîte par tronçon. Façades : 53,5k → 16,6k tris sur Romaniargues.
- **Drones instanciés** (`src/game/Targets.ts`) : corps fusionné (parties hors
  rotors) + 1 `InstancedMesh` par rotor + yeux instanciés — 42 meshes → 6 draw
  calls par passage (coût mesuré 106-120 → 18 calls/frame, drones en vue).
  Rotation des rotors par angle global (dt × 45), mapping `instanceId` → drone
  pour les impacts (`findDrone(object, instanceId)`), flash de touche via
  `instanceColor` (teinte multiplicative au lieu de l'émissif par matériaux
  clonés), drone détruit translaté à -10 000 m (matrice inversible pour le
  raycast), culling par sphère englobante recalculée sur les drones vivants.
- **LOD zombies** (`src/game/ZombieManager.ts`) : au-delà de 45 m le mesh
  simplifié à 20 % (24 046 → 4 809 tris) remplace le complet (retour < 35 m,
  hystérésis anti-popping), en partageant squelette, matériau et mixer — hitbox,
  IA et animations inchangés. **Piège** : le modèle source est en îlots non
  soudés (3 sommets/triangle) et meshoptimizer ne réduit rien sans soudure
  préalable (`mergeVertices`, qui ne fusionne que des sommets identiques sur
  tous les attributs — coutures de peau/UV préservées). Simplification async au
  chargement, zombies déjà spawnés équipés rétroactivement. Test `tests/lod.cjs`.

Mesures (menu, caméra fixe) : arène 429 → 217 draw calls, 1,35 M → 423k triangles ;
Romaniargues 255 → 229 draw calls, 437k → 279k triangles. Lot drones + LOD :
arène 211 → 113 calls au menu, Romaniargues 229 → 125 ; 6 zombies de debug
(3 à 14 m + 3 à 56 m) : +433k → +260k tris/frame (les 3 lointains passent à 20 %).
Reste à faire : résolution du MNT (129² = 32,8k tris).

## Détail des rues (phase 6)

`RomaniarguesLevel.buildStreetDetail()` ajoute du mobilier urbain **procédural
déterministe** (hash à graine fixe, aucun `Math.random`) guidé par les données OSM
(routes, bâtiments) et les portes générées : poteaux avec traverses le long des
routes, clôtures basses pleines le long des chemins, bancs, boîtes aux lettres,
tas de bois et tonneaux adossés aux bâtiments, cairns de pierres dans les champs,
plaques d'égout et marquage au sol (ligne discontinue) sur les chaussées. Tout est
fusionné dans les buckets de matériaux du bâti (`mergeGeometries`) : un seul
draw call supplémentaire (matériau `street` : pierres + peinture).

Colliders uniquement pour ce qui bloque vraiment (poteaux, clôtures, bancs,
tonneaux, tas de bois) ; jamais dans l'axe d'une porte, sur la chaussée ni près
des spawns/pickups — les tests `nav` et `interiors` restent verts. Mesures
(menu, caméra fixe) : Romaniargues **229 → 231 draw calls, 279k → 361k triangles**
(+32,7k tris de scène, ×3 passages). Captures : `.cache/shots/street-*.png`.

## Arsenal : 2ᵉ arme, switch et mêlée (phase 5)

- **Pistolet 9mm** (`WEAPONS.pistol`) : semi-auto, 40 dégâts, 12 coups,
  reserve 96, reload 1,5 s. Aucun GLB disponible → **modèle procédural**
  (`buildPistolModel` dans `src/weapon/ProceduralModels.ts`, boîtes/
  cylindres à l'échelle réelle, pièces `bolt`/`mag`/`barrel`/`trigger`
  nommées pour le rig générique) habillé des **mêmes matériaux** que le M4
  (`enhanceWeaponMaterials`, exporté depuis `assets.ts` ; teintes `Blade`/
  `Grip` ajoutées pour le couteau et les poignées). Variante data-driven :
  champ `procedural` de la config, utilisé si `modelKey` n'a pas de GLB.
- **`Arsenal`** (`src/weapon/Arsenal.ts`) : une `Weapon` par entrée de
  `WEAPONS`, switch **1 / 2 / molette** (`Input.consumeWheel`, latch comme
  les touches) avec transition **Lower/Raise** (0,16 s / 0,22 s). Munitions,
  cooldown et reload **par arme conservés** (une arme rangée n'est plus
  update : son reload est suspendu, pas annulé) ; HUD resynchronisé à chaque
  switch (nom + munitions, nouvel élément `#weapon-name`). Seule l'arme
  active touche la caméra (FOV) et le HUD. Caisses de munitions → arme active.
- **Mêlée** (`src/weapon/Melee.ts`) : touche **V**, couteau procédural
  (lame + garde + poignée), coup en 3 temps (armé 0,16 s → frappe 0,16 s →
  retour 0,23 s), impact à 0,22 s : raycast 2,2 m sur les **hitbox
  existantes** (multiplicateurs de zone réutilisés), 55 dégâts, cooldown
  0,35 s, pas de munitions ; l'arme à feu est masquée pendant le coup.
- Config viewmodel enrichie (défauts = comportement M4 inchangé) :
  `reloadMagDrop` (chute de chargeur, 0,2 m pour le pistolet) et
  `hipRotation` (rotation de hanche fondue à zéro en ADS).
- **Audio gelé** : le pistolet utilise le profil `pistol` déjà présent dans
  `AudioEngine` ; pour le couteau, aucun whoosh/contact chair n'existe →
  aucun appel (seul `audio.impact()` sur un mur, méthode existante).
- Test dédié : `node tests/arsenal.cjs` (7/7 : switch touches + molette,
  munitions/reload indépendants, mêlée sur zombie, HUD). Captures viewmodel :
  `.cache/shots/arsenal-*.png`.

## Cycle jour/nuit, ambiance & polish (phase 7)

- **`DayNightCycle`** (`src/core/DayNight.ts`) : horloge sur une **journée de
  14 minutes réelles** (24 h de jeu), départ à 16 h en mode auto. Facteur nuit
  continu (0 = jour, 1 = nuit) : nuit 21 h–5 h, jour 7 h–19 h, fondus
  smoothstep à l'aube (5–7 h) et au crépuscule (19–21 h). L'horloge n'avance
  qu'en jeu et en mode auto ; affichage discret `#clock` sous le score.
- **Option menu/pause** (sélecteur `CIEL` de l'overlay, `#daynight-selector`) :
  **Auto / Jour / Nuit**, persistée en `localStorage` (`fps-zombie-daynight`).
  Tout changement de mode est **fondu en ~1,5 s** (vitesse limitée), jamais un
  saut brutal ; en mode fixe l'horloge se cale sur midi / 22 h.
- **Ambiance par map** : `Level.ambience` (`LevelAmbience`) porte les
  constantes jour/nuit de chaque map (arène par défaut, surchargée par
  `RomaniarguesLevel`) : exposition tone mapping, `scene.environmentIntensity`,
  `scene.backgroundIntensity` (ciel visible), soleil/lune (même
  `DirectionalLight`, couleur bleutée la nuit), lumière hémisphérique (ajoutée
  à l'arène pour un rig identique sur les deux maps) et fog (couleur +
  distances resserrées la nuit → visibilité réduite). `Level.applyNightFactor(f)`
  pousse soleil/hémisphère/fog ; `DayNightCycle` gère exposition/HDRI/ciel.
  Romaniargues booste en plus `lampMaterial.emissiveIntensity` la nuit
  (**lampes émissives existantes réutilisées, aucune nouvelle lumière**).
- **Danger nocturne** : `ZombieManager.healthBonus` (piloté chaque frame par
  Game) applique **+10 % de PV** aux zombies créés à nuit noire
  (`1 + 0,1 × nightFactor`, interpolé pendant les transitions).
- **APIs de debug déterministes** : `debugSetTimeOfDay(hours)`,
  `debugSetNight(boolean)` (snap immédiat + resync du bonus de PV) ;
  `getDebugState().daynight` expose heure, mode, facteur nuit, horloge,
  exposition, intensités (env/ciel/soleil/hémisphère) et fog.
- **Polish vérifié (existant conservé)** : damage flash (`Hud.damageFlash` sur
  chaque dégât joueur), indicateur de vague + message de fin
  (`setWave` / `setWaveIntermission`), écran de mort « VOUS ÊTES MORT » avec
  score et bouton **REJOUER** fonctionnel (vérifié à l'exécution).
- Test dédié : `node tests/daynight.cjs` (11/11 : passage jour→nuit via debug,
  exposition/intensités qui changent, captures jour/nuit comparées par
  luminance PNG sur les **deux maps**, bonus de PV, option jour/nuit permanent
  + persistance après rechargement, fondu progressif). Captures :
  `.cache/shots/daynight-*.png`.

## Co-op local à 2 onglets (phase 8, première version)

- **Principe** : deux onglets de `http://localhost:5173` dans le **même
  navigateur** communiquent par **BroadcastChannel** (même origine, aucun
  serveur dédié, aucune dépendance). `?coop=host` crée la session, 
  `?coop=join` la rejoint ; `coopSession` (défaut `default`) partage le
  canal, `coopName` personnalise le nom affiché. Sans paramètre `coop`,
  aucune session n'est créée : **le solo est strictement inchangé**
  (`getDebugState().coop === null`).
- **Autorité hôte** : l'hôte simule seul les zombies (IA, vagues, dégâts) et
  diffuse leurs positions/états/PV **10 fois par seconde**
  (`ZombieManager.getReplicationState`, ids stables). Le client n'a **aucune
  IA locale** : il affiche des zombies répliqués (modèles skinnés, voir
  « Robustesse co-op » plus bas) et ses tirs sont résolus
  par l'hôte (`ZombieManager.resolveRemoteShot`, multiplicateurs de zone
  inclus) — le résultat lui revient par les snapshots.
- **Synchronisé** : position/rotation/santé des deux joueurs (avatar distant
  = capsule + repère avant + nom en sprite canvas), tirs et impacts
  (traceurs cosmétique chez le pair, hook `Weapon.onShot`), zombies
  (positions, états, PV, clip courant, vague), dégâts des zombies de l'hôte
  au client (`playerDamage` puis accusé `damaged` qui remonte la santé à
  l'hôte), score des kills du client. **Non synchronisé** : coups de
  couteau, drones et pickups (locaux), 2 joueurs maximum.
- **Déconnexion propre** : message `bye` (fermeture d'onglet) ou timeout de
  3 s sans nouvelle → avatar retiré, répliques purgées, message HUD
  « Coéquipier déconnecté » (`#coop-notice`).
- **Debug** : `getDebugState().coop` (rôle, session, pair, zombies
  répliqués, compteurs de messages), `debugCoopDisconnect()`,
  `debugSetRenderPaused(bool)` (suspend la boucle de rendu — indispensable
  pour les tests multi-onglets en rendu logiciel, les timers réseau
  continuant de tourner).
- Test dédié : `node tests/coop.cjs` (deux pages Puppeteer dans le même
  navigateur : appariement, avatars dans les deux sens, réplication
  hôte→client, tirs client→dégâts autoritaires hôte, zombie qui blesse le
  client avec accusé à l'hôte, déconnexion, non-régression solo).
- **Prochaine étape** : simulation autoritaire des zombies côté serveur
  (l'hôte navigateur reste auteur pour l'instant, voir section suivante).

## Co-op inter-machines : serveur WebSocket (phase 8 suite)

- **Principe** : `server/coop.mjs` (Node + `ws`) porte le **même protocole**
  de `Coop.ts` vers de vraies machines. Le paramètre d'URL `server`
  sélectionne le transport WebSocket ; **sans lui, BroadcastChannel reste le
  défaut** et le solo est inchangé.
- **Lancer le serveur** (port **8787** par défaut) :

  ```bash
  npm run coop                  # ws://localhost:8787
  COOP_PORT=9000 npm run coop   # port personnalisé
  node server/coop.mjs 9000     # équivalent en argument
  ```

- **Côté joueurs** (deux machines, même session) :
  - hôte : `http://hote:5173/?coop=host&server=ws://ADRESSE_SERVEUR:8787`
  - client : `http://client:5173/?coop=join&server=ws://ADRESSE_SERVEUR:8787`
  - `coopSession` (défaut `default`) nomme le salon, `coopName` le pseudo ;
    `server` vide (`?coop=host&server`) utilise la constante
    `DEFAULT_COOP_SERVER_URL` (`ws://localhost:8787`) de `src/core/Coop.ts`.
  - Le pare-feu de la machine serveur doit laisser passer le port (8787),
    et les pages servies en HTTPS exigeraient du `wss://`.
- **Rôle du serveur** : salons de session (2 joueurs max, même logique que
  `coopSession`), **attribution des identifiants joueur** (`assigned`),
  relais des messages du protocole entre pairs (le champ `from` est réécrit
  par le serveur), join/leave/déconnexion (un départ intempestif produit un
  **`bye` synthétisé** que le pair restant traite comme un `bye` natif),
  **heartbeat ping/pong** (10 s) et **timeout applicatif** (15 s sans
  aucun message). Répondeur de santé HTTP sur `/`.
- **Limite assumée de cette étape** : le modèle reste **hôte-autoritaire** —
  le serveur **relai et arbitre la connexion, il ne simule pas les zombies**
  (IA, vagues, dégâts restent calculés dans le navigateur de l'hôte ; si
  l'hôte quitte, la simulation s'arrête). Reconnexion automatique et
  réplication skinnée : voir la section suivante. Limites restantes :
  mêlée non répliquée, drones/pickups locaux.
- **Test dédié** : `node tests/coop-ws.cjs` — démarre le serveur sur un port
  éphémère, ouvre **deux navigateurs séparés** (hôte + client, ce que
  BroadcastChannel ne peut pas relier), vérifie appariement, identifiants
  serveur, avatar distant, réplication des zombies hôte→client, heartbeat,
  déconnexion propre, timeout d'un client muet, puis referme le serveur.

## Robustesse co-op : reconnexion automatique + réplication skinnée

- **Reconnexion automatique (transport WebSocket uniquement)** : à la perte
  de la socket, le client enchaîne les tentatives avec un **backoff
  exponentiel plafonné** (0,5 s → 1 → 2 → 4 → 8 s, puis 8 s), **10 essais
  par défaut**, configurable par `?coopRetryMax=` (options `reconnect` de
  `CoopSession`). Indicateur HUD persistant « Reconnexion… essai n »
  (`#coop-notice` via `Hud.coopStatus`), puis « Connexion rétablie » ou
  « Connexion perdue : … ». Un refus définitif du serveur (salon plein,
  connexion remplacée) ne déclenche **aucune** reconnexion.
  BroadcastChannel n'a pas de socket : solo et co-op local inchangés.
- **Reprise de session côté serveur** (`server/coop.mjs`) : chaque tentative
  présente `?resume=<ancienId>` ; le serveur **ressuscite le même
  identifiant** — soit depuis le « cimetière » du salon (identifiants
  libérés depuis moins de `resumeWindowMs`, 60 s par défaut), soit en
  **remplaçant proprement** une vieille socket encore ouverte (celle-ci
  reçoit `replaced` et ne se reconnecte pas à son tour ; garde anti-course
  sur la suppression d'entrée). Même salon, même identifiant, **pas de
  fantôme** (un seul avatar par pair, vérifié par `avatarGroupsInScene`).
- **Réplication visuelle skinnée** : le client clone le **même GLB** que
  l'hôte (`SkeletonUtils.clone`, normalisation identique à
  `ZombieManager.spawnAt`) et rejoue les snapshots 10 Hz : positions et
  rotations **interpolées en douceur** (damp + angle par plus court
  chemin), **clip d'animation répliqué par son nom** (champ `anim` du
  snapshot, `ZombieManager.getReplicationState`), PV suivis. Hitbox
  cosmétique invisible pour le raycast des tirs du client (toujours sans
  dégâts locaux) ; repli « capsule » si le prototype manque.
- **Limites documentées** : la phase dans le clip n'est pas synchronisée
  (un clip répliqué redémarre à sa transition), le timeScale de locomotion
  est estimé depuis les deltas de snapshots, un enchaînement du même clip
  d'action n'est pas rejoué à l'identique, pas de LOD sur les répliques.
- **Debug** : `getDebugState().coop.reconnect` (essais, délais, succès),
  répliques enrichies (`kind: 'skinned'|'capsule'`, `skinned`, `tris`,
  `clip`), `avatarGroupsInScene`, `replicatedGroupChildren` ; côté serveur
  `stats.resumed` / `stats.replaced` et `resumable`.
- **Test dédié** : `node tests/coop-reconnect.cjs` — volet A serveur
  (clients WebSocket bruts : cimetière, reprise du même id, remplacement
  propre), volet B navigateur (coupure pilotée depuis le serveur,
  reconnexion automatique avec HUD, même identifiant sans rechargement,
  re-pairage sans fantôme, reprise des snapshots, réplique skinnée prouvée
  par `tris`).

## Pistes d'évolution

- **Simulation autoritaire côté serveur** : déplacer IA/vagues/dégâts des
  zombies dans `server/coop.mjs` (le protocole `zombies`/`playerDamage` est
  déjà en place, il suffirait d'inverser la source de vérité).
- Autres armes via le système data-driven (shotgun, DMR…) —
  profils audio déjà prêts.
- Animations squelettiques (mains sur l'arme, rechargement tactique /
  à vide différenciés).
- Modèles photoréal scannés (les modèles Poly Pizza sont low-poly stylés).
- Ennemis avec IA, level design, textures 2K-4K.
