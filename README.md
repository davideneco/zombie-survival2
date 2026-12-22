# FPS Photoréaliste — Démo navigateur (Three.js r188 · WebGPU + TSL)

Démo de FPS jouable dans le navigateur : **WebGPURenderer** (fallback
WebGL2 automatique), post-processing **TSL** avec **GTAO** temps réel,
matériaux PBR **scannés** et **modèles glTF** (Poly Haven, CC0),
éclairage **HDRI réel** et audio 100 % procédural.

## Lancer la démo

```bash
npm install
npm run dev      # serveur de dev (http://localhost:5173)
npm run build    # typecheck strict + build de production dans dist/
npm run preview  # servir le build de production
```

Les assets (textures PBR, HDRI, modèles — ~22 Mo) sont versionnés dans
`public/assets/` — aucun téléchargement requis au build.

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
│   ├── Game.ts        # WebGPURenderer, HDRI, états, boucle (Timer), viewmodel fill light
│   ├── PostFX.ts      # pipeline TSL : pre-pass MRT normales, GTAO débruité,
│   │                  #   builtinAOContext, bloom, vignette, MSAA 4x
│   └── Input.ts       # clavier/souris, pointer lock
├── world/
│   ├── assets.ts      # chargement textures PBR + HDRI + modèles glTF, fabrique matériaux
│   ├── Level.ts       # arène : boxes texturées + modèles scannés clonés (colliders AABB)
│   ├── geometry.ts    # boxUV (densité de texels uniforme), ensureUV1 (aoMap)
│   └── textures.ts    # sprites procéduraux (étincelles, flash de bouche)
├── player/            # Player.ts : contrôleur FPS (collisions, saut, head bob)
├── weapon/
│   ├── Weapon.ts      # viewmodel (métal scanné), tir hitscan, recul, ADS, rechargement
│   └── Effects.ts     # traceurs, particules (quads instanciés billboardés), décals, explosions
├── game/              # Targets.ts : drones cibles, patrouille, dégâts, score
├── audio/             # AudioEngine.ts : synthèse WebAudio procédurale
├── ui/                # Hud.ts : HUD DOM
├── main.ts            # boot async : assets → Game.create()
└── style.css

public/assets/
├── textures/<id>/     # diff.jpg, nor_gl.jpg, arm.jpg (AO/rough/metal combinés)
├── hdri/              # kloofendal_48d_partly_cloudy_puresky_1k.hdr
└── models/<id>/       # <id>_1k.gltf + .bin + textures/ (glTF Poly Haven)
```

## Choix techniques

- **WebGPURenderer** (`three/webgpu`) : backend WebGPU natif, **fallback
  WebGL2 automatique** si WebGPU est indisponible — les nodes TSL sont
  compilés en WGSL ou GLSL selon le backend. Le backend actif est loggé
  dans la console (`[FPS] Backend de rendu : …`).
- **GTAO temps réel** (`GTAONode` + `DenoiseNode`) : pre-pass MRT qui
  exporte les normales view-space, AO calculée puis débruitée, injectée
  dans le terme indirect des matériaux via `builtinAOContext` (occlusion
  physiquement correcte, pas un assombrissement d'image). Diagnostic :
  `?ao=off` désactive l'AO, `?ao=only` affiche le buffer AO.
- **Bloom + vignette + MSAA 4x** en nodes TSL (`BloomNode`, `screenUV`,
  `scenePass.options.samples`). Tone mapping ACES + sRGB appliqués par
  le `RenderPipeline` (`outputColorTransform`).
- **HDRI en environnement direct** : `scene.environment = textureHDRI`
  (equirect) — le node system applique le PMREM automatiquement
  (`pmremTexture`). ⚠️ Ne pas pré-filtrer avec `PMREMGenerator` soi-même :
  double PMREM = environnement noir.
- **Particules en quads instanciés billboardés** : ⚠️ le WebGPURenderer
  rend les primitives `Points` en **1 pixel** (limitation WebGPU) — les
  particules utilisent un `InstancedMesh` de plans orientés face caméra.
- **Modèles glTF scannés** (Poly Haven CC0) : caisses, fûts explosifs,
  jerrycans, barrières béton — clonés, normalisés à l'échelle réelle,
  colliders AABB calculés depuis les bounding boxes.
- **Textures PBR scannées** : albédo + normal GL + map ARM (AO dans R,
  rugosité dans G, métalness dans B — les canaux exacts lus par three).
  `boxUV()` garantit une densité de texels uniforme (tuile de 2 m).
- **Performance** : pixel ratio plafonné à 1.5, textures/modèles 1K,
  effets poolés (zéro allocation en jeu), delta borné à 50 ms, GTAO en
  demi-résolution.

## Vérification headless (Puppeteer)

```bash
node .cache/verify.cjs   # charge la démo dans Chrome headless (WebGPU),
                         # capture les erreurs console + screenshots dans .cache/
```

Le script teste 3 modes (`?ao=off`, `?ao=only`, défaut) et sauvegarde
des screenshots — utile pour valider le rendu sans ouvrir le navigateur.

## Crédits assets

Textures, HDRI et modèles : [Poly Haven](https://polyhaven.com) — CC0.
- Textures : `concrete_floor_worn_001`, `concrete_wall_005`, `metal_plate_02`
- HDRI : `kloofendal_48d_partly_cloudy_puresky` (1K)
- Modèles : `wooden_crate_01`, `old_military_crate`, `Barrel_01`,
  `ammo_box`, `concrete_road_barrier`, `metal_jerrycan`, `plastic_crate_01`

## Pistes d'évolution

- **TRAA** (`TRAANode`) pour débruiter temporellement le GTAO et monter
  les samples sans bruit (nécessite un buffer vélocité dans le pre-pass).
- Remplacer le viewmodel procédural par un modèle d'arme scanné/modélisé.
- Ennemis avec IA, armes interchangeables (data-driven), level design.
- Textures/modèles en 2K-4K, parallax mapping, décals de sang/impacts avancés.
