/**
 * Configuration data-driven des armes. Ajouter une nouvelle arme =
 * ajouter une entrée ici + son modèle GLB dans GameAssets.models.
 * Le Weapon, le WeaponRig et l'AudioEngine sont génériques.
 *
 * Variante sans GLB (phase 5) : champ `procedural` → modèle construit dans
 * src/weapon/ProceduralModels.ts avec les matériaux existants.
 */
export type SoundProfile = 'rifle' | 'pistol' | 'shotgun';

/** Identifiants des modèles procéduraux disponibles (ProceduralModels.ts). */
export type ProceduralModelId = 'pistol';

export interface WeaponConfig {
  id: string;
  name: string;
  /** Clé du modèle dans GameAssets.models. */
  modelKey: string;
  /** Modèle procédural de secours si aucun GLB n'est chargé (phase 5). */
  procedural?: ProceduralModelId;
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
  /** Chute du chargeur pendant le reload, en mètres viewmodel (défaut 0,5 :
   *  valeur historique du M4). Une arme de poing utilise ~0,2 pour rester
   *  proportionnée. La composante avant suit (×0,12, comme le M4). */
  reloadMagDrop?: number;
  hipPosition: [number, number, number];
  adsPosition: [number, number, number];
  /** Rotation de base du viewmodel en hanche (radians), fondu à zéro en ADS
   *  pour garder les organes de visée alignés. Défaut [0,0,0] (M4 inchangée).
   *  Utile pour montrer le flanc d'une arme de poing au lieu de son arrière. */
  hipRotation?: [number, number, number];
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
    // L'arme est centrée sur sa bounding box : reculée à 0,78 m, sa crosse
    // reste à ~0,4 m de l'œil (avant : 0,25 m, d'où une arme démesurée et
    // déformée par la perspective).
    hipPosition: [0.3, -0.29, -0.95],
    adsPosition: [0, -0.16, -0.72],
    hipFov: 75,
    adsFov: 52,
    recoilPitch: 0.005,
    recoilYaw: 0.003,
    recoilKick: 6,
    spreadPerShot: 0.0045,
    maxSpread: 0.028,
    sound: 'rifle',
  },
  // Pistolet procédural (phase 5) : pas de GLB disponible, modèle construit
  // dans ProceduralModels.ts. Arme de poing semi-auto : 40 dégâts (3 coups
  // torse / 1 tête à 100 PV de zombie), 12 coups, reload court. Équilibrée
  // en retrait du M4 (358 dps) : ~180 dps théorique, clic par clic.
  pistol: {
    id: 'pistol',
    name: 'Pistolet 9mm',
    modelKey: 'weapon_pistol',
    procedural: 'pistol',
    targetLength: 0.24,
    damage: 40,
    fireInterval: 0.22,
    auto: false,
    magSize: 12,
    reserveMax: 96,
    reloadDuration: 1.5,
    reloadMagDrop: 0.2,
    // Viewmodel : arme de poing plus proche de l'œil que le M4 mais pas au
    // point de dominer l'écran. En ADS, la ligne de visée (haut des organes,
    // ~0,095 m au-dessus du centre de la bbox normalisée) arrive au centre.
    hipPosition: [0.22, -0.2, -0.62],
    adsPosition: [0, -0.095, -0.6],
    // Hanche : canon légèrement rentré vers le centre (rotation.y > 0) pour
    // montrer le flanc de l'arme au lieu de son arrière, et très léger cant.
    hipRotation: [0.03, 0.22, -0.05],
    // hipFov identique au M4 : pas de saut de FOV pendant le switch.
    hipFov: 75,
    adsFov: 55,
    recoilPitch: 0.009,
    recoilYaw: 0.005,
    recoilKick: 5,
    spreadPerShot: 0.006,
    maxSpread: 0.03,
    sound: 'pistol',
  },
};
