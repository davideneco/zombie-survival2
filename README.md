# FPS Photoréaliste — Démo navigateur (Three.js + TypeScript)

Démo de FPS jouable dans le navigateur, construite comme une base
saine pour un futur jeu : architecture modulaire, matériaux PBR
**scannés** (Poly Haven, CC0), éclairage **HDRI réel**, post-processing
(bloom, vignette, SMAA) et audio synthétisé.

## Lancer la démo

```bash
npm install
npm run dev      # serveur de dev (http://localhost:5173)
npm run build    # typecheck + build de production dans dist/
npm run preview  # servir le build de production
```

Les assets (textures PBR + HDRI, ~7,5 Mo) sont versionnés dans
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
3 impacts pour le détruire, respawn après 2,5 s).

## Architecture

```
src/
├── core/
│   ├── Game.ts        # orchestrateur : renderer, HDRI, post-processing, états, boucle
│   └── Input.ts       # clavier/souris, pointer lock
├── world/
│   ├── assets.ts      # chargement des maps PBR scannées + HDRI, fabrique de matériaux
│   ├── Level.ts       # arène, colliders Box3, meshes "shootables", soleil
│   ├── geometry.ts    # boxUV (densité de texels uniforme), ensureUV1 (aoMap)
│   └── textures.ts    # sprites procéduraux (étincelles, flash de bouche)
├── player/
│   └── Player.ts      # contrôleur FPS : déplacements, collisions, head bob
├── weapon/
│   ├── Weapon.ts      # viewmodel (métal scanné), tir hitscan, recul, ADS, rechargement
│   └── Effects.ts     # traceurs, étincelles, décals, explosions (poolés)
├── game/
│   └── Targets.ts     # drones cibles, patrouille, dégâts, score
├── audio/
│   └── AudioEngine.ts # effets sonores 100 % procéduraux (WebAudio)
├── ui/
│   └── Hud.ts         # HUD DOM : crosshair, munitions, score, overlays
├── main.ts            # point d'entrée (chargement des assets puis Game)
└── style.css          # styles HUD / overlays

public/assets/
├── textures/<id>/     # diff.jpg (albédo), nor_gl.jpg (normal), arm.jpg (AO/rough/metal)
└── hdri/              # ciel HDRI 1K (.hdr)
```

## Choix techniques realism

- **Textures PBR scannées (Poly Haven, CC0)** : albédo + normal map GL +
  map ARM combinée (AO dans R, rugosité dans G, métalness dans B — les
  canaux exacts lus par three.js). Fini le rendu « cubique » des textures
  procédurales.
- **HDRI réel** (`kloofendal_48d_partly_cloudy_puresky`) : utilisé à la fois
  comme ciel visible (`scene.background`) et comme source d'éclairage /
  réflexions (`scene.environment`), converti en PMREM automatiquement.
- **Densité de texels uniforme** : `boxUV()` remet à l'échelle les UV de
  chaque boîte selon ses dimensions (tuile de 2 m), donc un mur de 40 m
  et un pilier de 1 m ont le même grain de béton.
- **Géométries biseautées** : caisses en `RoundedBoxGeometry` — les arêtes
  arrondies accrochent la lumière et cassent l'aspect « Minecraft ».
- **Post-processing** (`EffectComposer`) : RenderPass (linéaire HDR) →
  UnrealBloomPass subtil (émissifs, reflets) → OutputPass (tonemapping
  ACES + sRGB) → vignette cinématographique → SMAA (anti-aliasing).
- **Performance** : pixel ratio plafonné à 1.5, textures 1K, effets poolés
  (zéro allocation en cours de partie), delta time borné à 50 ms.
- **Audio procédural** : aucun fichier son, tout est synthétisé (WebAudio).

## Crédits assets

Textures et HDRI : [Poly Haven](https://polyhaven.com) — licence CC0.
- `concrete_floor_worn_001`, `concrete_wall_005`, `wood_planks`,
  `rusty_metal_02`, `metal_plate_02` (maps 1K JPG)
- `kloofendal_48d_partly_cloudy_puresky` (HDRI 1K)

## Pistes d'évolution

- **WebGPU + TSL** (`three/webgpu`) : le GTAO/SSAO moderne n'existe que
  en nodes TSL dans les versions récentes de three — migrer le renderer
  débloquerait une occlusion ambiante temps réel de qualité.
- Remplacer les géométries primitives par des modèles scannés/
  modélisés (caisses, fûts, armes) avec de vrais UV.
- Ajouter des ennemis avec IA, des armes interchangeables (data-driven),
  et un vrai level design.
- Passer les textures en 2K/4K et ajouter du parallax mapping pour les
  murs vus de près.
