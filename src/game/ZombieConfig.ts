/**
 * Configuration data-driven des zombies. Ajouter un nouveau type de
 * zombie = ajouter une entrée ici + son modèle GLB dans GameAssets
 * (models + animations). Le ZombieManager est générique.
 */
export interface ZombieConfig {
  id: string;
  /** Clé du modèle dans GameAssets.models / animations. */
  modelKey: string;
  /** Correspondance état → nom du clip dans le GLB. */
  clips: {
    idle: string;
    walk: string;
    attack: string;
    hit: string;
    death: string;
  };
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
}

export const ZOMBIES: Record<string, ZombieConfig> = {
  // Vinish.Dev « Zombie Walker » — CC BY 4.0 (crédit README).
  // Clips du GLB : Idle, Walk, Run, Attack, Bite, Hit, Death, Scream.
  walker: {
    id: 'walker',
    modelKey: 'zombie_walker',
    clips: {
      idle: 'Idle',
      walk: 'Walk',
      attack: 'Attack',
      hit: 'Hit',
      death: 'Death',
    },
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
  },
};
