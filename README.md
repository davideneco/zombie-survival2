# FPS Photoréaliste — Démo navigateur (Three.js r188 · WebGPU + TSL + TRAA)

Démo de FPS jouable dans le navigateur : **WebGPURenderer** (fallback
WebGL2 automatique), post-processing **TSL** avec **GTAO temporel**
débruité par **TRAA**, matériaux PBR **scannés**, **modèles glTF/GLB**
(Poly Haven + Poly Pizza, CC0/CC-BY), éclairage **HDRI réel** et audio
100 % procédural.

## Lancer la démo

```bash
npm install
npm run dev      # serveur de dev (http://localhost:5173)
npm run build    # typecheck strict + build de production dans dist/
npm run preview  # servir le build de production
```

Les assets (~22 Mo) sont versionnés dans `public/assets/` — aucun
téléchargement requis au build.

## Contrôles

| Action | Touche |
|---|---|
| Se déplacer | ZQSD / WASD |
| Viser | Souris (pointer lock) |
| Tirer | Clic gauche (automatique) |
| Visée ADS | Clic droit |
| Recharger | R |
| Sprinter | Shift |
| Sauter | Espace |
| Pause | Échap |

But : détruire un maximum de drones en 60 secondes (100 pts par drone,
3 impacts, respawn après 2,5 s).

## Architecture

```
src/
├── core/
│   ├── Game.ts        # WebGPURenderer (sans antialias : voir pièges), HDRI,
│   │                  #   états, boucle (Timer), fill light du viewmodel
│   ├── PostFX.ts      # pipeline TSL : pre-pass MRT (normales + vélocité),
│   │                  #   TRAA, GTAO temporel via builtinAOContext, bloom, vignette
│   ├── Input.ts       # clavier/souris, pointer lock
│   └── types/         # three-tsl.d.ts : augmentation de types (const velocity)
├── world/
│   ├── assets.ts      # chargement textures PBR + HDRI + modèles glTF/GLB,
│   │                  #   préparation matériaux (ombres, anisotropie, PBR arme/drone)
│   ├── Level.ts       # arène : boxes texturées + modèles scannés clonés (colliders AABB)
│   ├── geometry.ts    # boxUV (densité de texels uniforme), ensureUV1 (aoMap)
│   └── textures.ts    # sprites procéduraux (étincelles, flash de bouche)
├── player/            # Player.ts : contrôleur FPS (collisions, saut, head bob)
├── weapon/
│   ├── Weapon.ts      # viewmodel = modèle GLB normalisé (canon → -Z, 0.72 m),
│   │                  #   tir hitscan, recul, ADS, rechargement, flash à la bouche
│   └── Effects.ts     # traceurs, particules (quads instanciés billboardés), décals
├── game/
│   └── Targets.ts     # drones quadcopter GLB : rotors animés (pivots), œil émissif,
│                      #   orientation selon la trajectoire, flash de touche par matériau
├── audio/             # AudioEngine.ts : synthèse WebAudio procédurale
├── ui/                # Hud.ts : HUD DOM
├── main.ts            # boot async : assets → Game.create()
└── style.css

public/assets/
├── textures/<id>/     # diff.jpg, nor_gl.jpg, arm.jpg (AO/rough/metal combinés)
├── hdri/              # kloofendal_48d_partly_cloudy_puresky_1k.hdr
└── models/
    ├── <id>/          # modèles glTF Poly Haven (caisses, fûts, barrières…)
    ├── weapon_m4/     # carabine GLB (Quaternius, CC0)
    └── drone_quad/    # quadcopter GLB (NateGazzard, CC-BY 3.0)
```

## Choix techniques

- **WebGPURenderer** (`three/webgpu`) : backend WebGPU natif, **fallback
  WebGL2 automatique**. Backend actif loggé dans la console
  (`[FPS] Backend de rendu : …`).
- **TRAA** (`TRAANode`) : anti-aliasing temporel + débruitage temporel du
  GTAO. Nécessite un buffer **vélocité** dans le pre-pass MRT
  (`mrt({ output: packNormalToRGB(normalView), velocity })`, texture RG
  16 bits). Le GTAO passe en `useTemporalFiltering = true`.
- **GTAO** (`GTAONode`) injecté dans le terme indirect des matériaux via
  `builtinAOContext` — occlusion physiquement correcte. Diagnostic :
  `?ao=off` (sans AO), `?ao=only` (buffer AO en niveaux de gris).
- **Bloom + vignette** en nodes TSL par-dessus le résultat TRAA ; tone
  mapping ACES + sRGB appliqués par le `RenderPipeline`.
- **HDRI en environnement direct** : `scene.environment = textureHDRI`
  (equirect) — le node system applique le PMREM automatiquement.
- **Viewmodel normalisé automatiquement** : l'axe le plus long du GLB
  devient l'axe du canon (-Z), échelle normalisée (0.72 m), centrage sur
  la bounding box, bouche du canon calculée depuis la bbox → le flash de
  bouche suit n'importe quel modèle d'arme remplacé.
- **Drones animés** : rotors mis en rotation via des pivots centrés sur
  chaque rotor (les nœuds du GLB sont à l'origine), orientation dans la
  direction de patrouille, matériaux clonés par drone pour le flash de
  touche individuel.

## Pièges rencontrés (documentés pour la maintenance)

- **Double PMREM = environnement noir** : ne pas pré-filtrer le HDRI avec
  `PMREMGenerator` avant de l'assigner à `scene.environment`.
- **`antialias: true` sur le WebGPURenderer = conflit TRAA** : les
  `PassNode` héritent du sample count du renderer ; avec MSAA 4x le TRAA
  ne peut plus copier le depth. Solution : pas d'`antialias` sur le
  renderer + `prePass.options.samples = 0` explicite (l'AA vient du TRAA).
- **Points rendus en 1 pixel** par le WebGPURenderer (limitation WebGPU) :
  particules en `InstancedMesh` de quads billboardés.
- **`PCFSoftShadowMap` supprimé** dans le WebGPURenderer → `PCFShadowMap`.
- **`THREE.Clock` déprécié** → `THREE.Timer`.
- **const `velocity` absente des types** @types/three 0.188 (présente au
  runtime) → augmentation de module dans `src/types/three-tsl.d.ts`.
- **Matériaux GLB quasi noirs** (baseColor ~0.02) : éclaircis au chargement
  dans `assets.ts` (`enhanceWeaponMaterials`).

## Vérification headless (Puppeteer)

```bash
node .cache/verify.cjs   # Chrome headless (WebGPU) : erreurs console +
                         # screenshots dans .cache/ pour 3 modes AO
```

## Crédits assets

- Textures, HDRI, modèles de props : [Poly Haven](https://polyhaven.com) — **CC0**
  (`concrete_floor_worn_001`, `concrete_wall_005`,
  `kloofendal_48d_partly_cloudy_puresky`, `wooden_crate_01`,
  `old_military_crate`, `Barrel_01`, `ammo_box`, `concrete_road_barrier`,
  `metal_jerrycan`, `plastic_crate_01`)
- Arme « Assault Rifle » : **Quaternius** — **CC0**, via
  [Poly Pizza](https://poly.pizza/m/Bgvuu4CUMV) (archive Google Poly)
- Drone « Drone » : **NateGazzard** — **CC-BY 3.0**, via
  [Poly Pizza](https://poly.pizza/m/DNbUoMtG3H) (archive Google Poly)

## Pistes d'évolution

- Modèles d'arme/drone **photoreal scannés** (les modèles Poly Pizza sont
  low-poly stylés — un scan 4K changerait encore la donne, mais les
  licences CC0 sont rares pour les armes).
- Animations squelettiques (rechargement animé sur le modèle, rotors
  avec motion blur).
- Ennemis avec IA, armes interchangeables (data-driven), level design.
- Textures/modèles 2K-4K, parallax mapping.
