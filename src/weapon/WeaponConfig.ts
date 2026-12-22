/**
 * Configuration data-driven des armes. Ajouter une nouvelle arme =
 * ajouter une entrée ici + son modèle GLB dans GameAssets.models.
 * Le Weapon, le WeaponRig et l'AudioEngine sont génériques.
 */
export type SoundProfile = 'rifle' | 'pistol' | 'shotgun';

export interface WeaponConfig {
  id: string;
  name: string;
  /** Clé du modèle dans GameAssets.models. */
  modelKey: string;
  /** Longueur normalisée du modèle en mètres (viewmodel). */
  targetLength: number;
  damage: number;
  /** Secondes entre deux tirs. */
  fireInterval: number;
  auto: boolean;
  magSize: number;
  reserveMax: number;
  /** Durée du reload en secondes (pilote la timeline d'animation). */
  reloadDuration: number;
  hipPosition: [number, number, number];
  adsPosition: [number, number, number];
  hipFov: number;
  adsFov: number;
  recoilPitch: number;
  recoilYaw: number;
  /** Impulsion du ressort de recul (anime aussi la culasse). */
  recoilKick: number;
  spreadPerShot: number;
  maxSpread: number;
  sound: SoundProfile;
}

export const WEAPONS: Record<string, WeaponConfig> = {
  m4: {
    id: 'm4',
    name: 'M4 Carbine',
    modelKey: 'weapon_m4',
    targetLength: 0.72,
    damage: 34,
    fireInterval: 0.095,
    auto: true,
    magSize: 30,
    reserveMax: 180,
    reloadDuration: 2.2,
    hipPosition: [0.32, -0.28, -0.62],
    adsPosition: [0, -0.21, -0.5],
    hipFov: 75,
    adsFov: 52,
    recoilPitch: 0.005,
    recoilYaw: 0.003,
    recoilKick: 6,
    spreadPerShot: 0.0045,
    maxSpread: 0.028,
    sound: 'rifle',
  },
};
