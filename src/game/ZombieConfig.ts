/**
 * Configuration data-driven des zombies. Ajouter un nouveau type de
 * zombie = ajouter une entrée ici + son modèle GLB dans GameAssets
 * (models + animations). Le ZombieManager est générique.
 */
/** Nom de zone de hitbox. */
export type HitZoneName = 'head' | 'torso' | 'legs';

/** Une zone de hitbox : forme, placement (fractions de la hauteur du
 *  zombie) et multiplicateur de dégâts (type COD : tête ×2,5). */
export interface HitZone {
  shape: 'sphere' | 'capsule';
  /** Centre Y en fraction de la hauteur. */
  y: number;
  /** Rayon en fraction de la hauteur. */
  radius: number;
  /** Longueur de la section centrale (capsule uniquement), fraction hauteur. */
  length?: number;
  /** Multiplicateur de dégâts dans cette zone. */
  multiplier: number;
}

export interface ZombieConfig {
  id: string;
  /** Clé du modèle dans GameAssets.models / animations. */
  modelKey: string;
  /** Correspondance état → nom du clip dans le GLB. */
  clips: {
    idle: string;
    walk: string;
    run: string;
    attack: string;
    bite: string;
    hit: string;
    death: string;
    /** Clip joué pendant la sortie de terre au spawn. */
    spawn: string;
  };
  /** Durée de l'animation de spawn (sortie de terre), en secondes. */
  spawnDuration: number;
  health: number;
  /** Vitesse de déplacement en poursuite (m/s). */
  speed: number;
  /** Dégâts infligés par coup au joueur. */
  damage: number;
  /** Distance à partir de laquelle le zombie attaque (m). */
  attackRange: number;
  /** Secondes entre deux coups. */
  attackCooldown: number;
  /** Délai entre le début de l'animation d'attaque et le coup porté (s). */
  attackWindup: number;
  /** Points au score quand le zombie est tué. */
  score: number;
  /** Rayon du cylindre de collision / hitbox (m). */
  radius: number;
  /** Hauteur normalisée du modèle (m). */
  height: number;
  /** Offset de rotation du modèle si il ne fait pas face à +Z (radians). */
  modelYawOffset: number;
  /**
   * Vitesse au sol (m/s) couverte par chaque clip de locomotion à
   * timeScale 1 — sert à synchroniser l'animation avec le déplacement
   * réel (anti foot-sliding). À ajuster par modèle.
   */
  walkClipSpeed: number;
  runClipSpeed: number;
  /** Zones de hitbox et multiplicateurs de dégâts. */
  hitZones: Record<HitZoneName, HitZone>;
}

export const ZOMBIES: Record<string, ZombieConfig> = {
  // Walker Vinish.Dev CC BY 4.0 (conservé) et infected Rikindle3D CC0
  // (zombie principal dans Game.ts) — crédits détaillés dans README.md.
  // Clips du GLB : Idle, Walk, Run, Attack, Bite, Hit, Death, Scream.
  walker: {
    id: 'walker',
    modelKey: 'zombie_walker',
    clips: {
      idle: 'Idle',
      walk: 'Walk',
      run: 'Run',
      attack: 'Attack',
      bite: 'Bite',
      hit: 'Hit',
      death: 'Death',
      spawn: 'Scream',
    },
    spawnDuration: 1.8,
    health: 100,
    speed: 2.0,
    damage: 12,
    attackRange: 1.7,
    attackCooldown: 1.5,
    attackWindup: 0.45,
    score: 100,
    radius: 0.35,
    height: 1.8,
    modelYawOffset: 0,
    walkClipSpeed: 1.1,
    runClipSpeed: 2.6,
    // Zones calculées en fractions de la hauteur (1,8 m) : couverture
    // continue de 0,20 m à 1,82 m sans trou entre les zones.
    hitZones: {
      head: { shape: 'sphere', y: 0.93, radius: 0.08, multiplier: 2.5 },
      torso: { shape: 'capsule', y: 0.66, radius: 0.11, length: 0.28, multiplier: 1.0 },
      legs: { shape: 'capsule', y: 0.3, radius: 0.09, length: 0.36, multiplier: 0.75 },
    },
  },
  // « Male City Zombie » — Rikindle3D, CC0 (crédit README).
  // Gameplay repris du Walker pour isoler le changement de modèle.
  // Clips exportés : Idle, Idle2, Walk, WalkSlow, Run, Attack, Attack2,
  // Attack3, Hit, Death, Scream. Attack3 sert de morsure.
  infected: {
    id: 'infected',
    modelKey: 'zombie_infected',
    clips: {
      idle: 'Idle',
      walk: 'Walk',
      run: 'Run',
      attack: 'Attack',
      bite: 'Attack3',
      hit: 'Hit',
      death: 'Death',
      spawn: 'Scream',
    },
    spawnDuration: 1.8,
    health: 100,
    speed: 2.0,
    damage: 12,
    attackRange: 1.7,
    attackCooldown: 1.5,
    attackWindup: 0.45,
    score: 100,
    radius: 0.35,
    height: 1.8,
    modelYawOffset: 0,
    walkClipSpeed: 1.1,
    runClipSpeed: 2.6,
    hitZones: {
      head: { shape: 'sphere', y: 0.93, radius: 0.08, multiplier: 2.5 },
      torso: { shape: 'capsule', y: 0.66, radius: 0.11, length: 0.28, multiplier: 1.0 },
      legs: { shape: 'capsule', y: 0.3, radius: 0.09, length: 0.36, multiplier: 0.75 },
    },
  },
};

/** Paramètres d'une vague de survival (difficulté croissante, plafonnée). */
export interface WaveParams {
  /** Nombre total de zombies à spawner dans la vague. */
  total: number;
  /** Nombre maximum de zombies vivants simultanément. */
  maxAlive: number;
  /** Secondes entre deux spawns. */
  spawnInterval: number;
  /** Multiplicateur de vitesse. */
  speedMul: number;
  /** Multiplicateur de santé. */
  healthMul: number;
}

/**
 * Courbe de difficulté : vague 1 = 3 zombies lents, puis +2 zombies par
 * vague, jusqu'à 10 vivants simultanés, vitesse ×1,6 et santé ×2,5 max.
 */
export function waveParams(wave: number): WaveParams {
  const w = Math.max(1, wave);
  return {
    total: 3 + 2 * (w - 1),
    maxAlive: Math.min(3 + Math.floor(w / 2), 10),
    spawnInterval: Math.max(2.5 - w * 0.15, 1.2),
    speedMul: Math.min(1 + 0.05 * (w - 1), 1.6),
    healthMul: Math.min(1 + 0.1 * (w - 1), 2.5),
  };
}
