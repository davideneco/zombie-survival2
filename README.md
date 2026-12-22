# FPS Photoréaliste — Démo navigateur (Three.js + TypeScript)

Démo de FPS jouable dans le navigateur, construite comme une base
saine pour un futur jeu : architecture modulaire, matériaux PBR
procéduraux (aucun asset externe), audio synthétisé et effets poolés.

## Lancer la démo

```bash
npm install
npm run dev      # serveur de dev (http://localhost:5173)
npm run build    # typecheck + build de production dans dist/
npm run preview  # servir le build de production
```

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
│   ├── Game.ts        # orchestrateur : renderer, états, boucle de jeu
│   └── Input.ts       # clavier/souris, pointer lock
├── world/
│   ├── Level.ts       # arène, colliders Box3, meshes "shootables", lumières
│   └── textures.ts    # textures PBR procédurales (canvas 2D)
├── player/
│   └── Player.ts      # contrôleur FPS : déplacements, collisions, head bob
├── weapon/
│   ├── Weapon.ts      # viewmodel, tir hitscan, recul, ADS, rechargement
│   └── Effects.ts     # traceurs, étincelles, décals, explosions (poolés)
├── game/
│   └── Targets.ts     # drones cibles, IA de patrouille, dégâts, score
├── audio/
│   └── AudioEngine.ts # effets sonores 100 % procéduraux (WebAudio)
├── ui/
│   └── Hud.ts         # HUD DOM : crosshair, munitions, score, overlays
├── main.ts            # point d'entrée
└── style.css          # styles HUD / overlays
```

## Choix techniques

- **TypeScript strict + Three.js** : standard de l'industrie 3D web,
  écosystème immense, maintenance et recrutement facilités.
- **Rendu réaliste sans assets** : matériaux `MeshStandardMaterial`
  (métal/rugosité), textures générées en canvas (béton fissuré, bois,
  métal brossé), environnement PMREM (`RoomEnvironment`) pour les
  réflexions, soleil avec ombres PCF douces, tone mapping ACES.
- **Performance** : pixel ratio plafonné, géométries et matériaux
  partagés, effets poolés (zéro allocation en cours de partie),
  delta time borné à 50 ms.
- **Audio procédural** : aucun fichier son à charger, tout est
  synthétisé via WebAudio.

## Pistes d'évolution

- Remplacer les textures procédurales par des assets PBR scannés
  (Poly Haven, ambientCG) pour monter en photoréalisme.
- Migrer le renderer vers **WebGPU** (`three/webgpu`) quand le support
  navigateur sera généralisé : compute shaders, meilleur scaling.
- Ajouter des ennemis avec IA (navigation, états), des armes
  interchangeables (data-driven), et un vrai level design.
- Côté Rust : une version **Bevy compilée en WASM** est envisageable
  pour un projet plus ambitieux, mais l'écosystème 3D web Rust reste
  jeune (builds lents, API mouvantes) — à réévaluer dans 1-2 ans.
