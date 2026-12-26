import * as THREE from 'three/webgpu';
import { Level } from '../world/Level';

/** Mode du cycle jour/nuit (option menu/pause, persistée en localStorage). */
export type DayNightMode = 'auto' | 'day' | 'night';

/** Durée réelle d'une journée complète (24 h) : 14 minutes. */
export const DAY_LENGTH_SECONDS = 14 * 60;
/** Heure de départ d'une partie en mode auto (fin d'après-midi : la nuit
 *  tombe après ~2 minutes de jeu, le cycle complet reste observable). */
const START_HOUR = 16;
/** Bonus de PV des zombies à nuit noire (+10 %), interpolé par nightFactor. */
export const NIGHT_HP_BONUS = 0.1;
/** Vitesse du fondu jour↔nuit lors d'un changement de mode (unités/s) :
 *  un basculement complet prend ~1,5 s de temps de jeu, sans saut brutal.
 *  En mode auto la cible dérive lentement (crépuscule = 2 h ≈ 70 s) et le
 *  facteur la suit sans à-coup. */
const TRANSITION_SPEED = 0.7;
/** Clé localStorage de l'option jour/nuit. */
const STORAGE_KEY = 'fps-zombie-daynight';

/**
 * Facteur nuit cible pour une heure (0 = plein jour, 1 = nuit noire) :
 * nuit 21 h–5 h, jour 7 h–19 h, fondus smoothstep à l'aube (5–7 h) et
 * au crépuscule (19–21 h).
 */
export function nightFactorForHour(hour: number): number {
  const smooth = (x: number): number => {
    const t = THREE.MathUtils.clamp(x, 0, 1);
    return t * t * (3 - 2 * t);
  };
  if (hour >= 7 && hour < 19) return 0;
  if (hour >= 21 || hour < 5) return 1;
  if (hour >= 19) return smooth((hour - 19) / 2); // crépuscule 19 h → 21 h
  return 1 - smooth((hour - 5) / 2); // aube 5 h → 7 h
}

/**
 * Cycle jour/nuit jouable (phase 7) : horloge sur une journée de 14 minutes
 * réelles, ambiance progressive (soleil/lune, hémisphère, fog, environnement
 * HDRI, ciel visible, exposition) et option auto / toujours jour / toujours
 * nuit persistée en localStorage. Le facteur nuit pilote aussi le bonus de
 * PV des zombies (appliqué par Game dans ZombieManager.healthBonus).
 *
 * Déterminisme des tests : debugSetTimeOfDay / debugSetNight fixent l'état
 * et l'appliquent aussitôt (snap), sans attendre le fondu.
 */
export class DayNightCycle {
  mode: DayNightMode = 'auto';
  /** Heure courante (0–24) ; n'avance qu'en mode auto et en jeu. */
  hour = START_HOUR;
  /** Facteur nuit réellement appliqué (lisse vers sa cible). */
  nightFactor = 0;
  private targetNight = 0;

  constructor(
    private readonly renderer: THREE.WebGPURenderer,
    private readonly scene: THREE.Scene,
    private readonly level: Level,
  ) {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'auto' || saved === 'day' || saved === 'night') this.mode = saved;
    this.applyHourForMode();
    this.targetNight = this.computeTarget();
    // État initial appliqué d'emblée (pas de fondu au chargement).
    this.nightFactor = this.targetNight;
    this.apply();
  }

  /** Avance l'horloge (jeu + mode auto) et lisse le facteur nuit vers sa
   *  cible ; ré-applique l'ambiance uniquement pendant les transitions. */
  update(dt: number, playing: boolean): void {
    if (playing && this.mode === 'auto') {
      this.hour = (this.hour + (dt * 24) / DAY_LENGTH_SECONDS) % 24;
    }
    this.targetNight = this.computeTarget();
    const diff = this.targetNight - this.nightFactor;
    if (Math.abs(diff) > 1e-4) {
      const step = Math.sign(diff) * Math.min(Math.abs(diff), TRANSITION_SPEED * dt);
      this.nightFactor = THREE.MathUtils.clamp(this.nightFactor + step, 0, 1);
      this.apply();
    }
  }

  /** Change le mode (option menu/pause) et le persiste. Le fondu reste
   *  progressif : seule la cible change, nightFactor la rejoint via update(). */
  setMode(mode: DayNightMode): void {
    this.mode = mode;
    localStorage.setItem(STORAGE_KEY, mode);
    this.applyHourForMode();
  }

  /** Debug déterministe : fixe l'heure (0–24 h) en mode auto et applique
   *  aussitôt l'ambiance correspondante (tests headless). */
  debugSetTimeOfDay(hours: number): void {
    this.mode = 'auto';
    this.hour = THREE.MathUtils.clamp(hours, 0, 24) % 24;
    this.snap();
  }

  /** Debug déterministe : force la nuit (true) ou le jour (false) et
   *  applique aussitôt (tests headless). */
  debugSetNight(night: boolean): void {
    this.mode = night ? 'night' : 'day';
    this.applyHourForMode();
    this.snap();
  }

  /** Horloge affichée dans le HUD (« 18:42 »). */
  clockLabel(): string {
    const h = Math.floor(this.hour) % 24;
    const m = Math.floor((this.hour - Math.floor(this.hour)) * 60);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  /** État exposé dans getDebugState() (tests headless). */
  getDebugState(): Record<string, unknown> {
    const fog = this.scene.fog;
    return {
      hour: +this.hour.toFixed(3),
      mode: this.mode,
      night: +this.nightFactor.toFixed(3),
      clock: this.clockLabel(),
      exposure: +this.renderer.toneMappingExposure.toFixed(3),
      envIntensity: +this.scene.environmentIntensity.toFixed(3),
      backgroundIntensity: +this.scene.backgroundIntensity.toFixed(3),
      sunIntensity: +this.level.sun.intensity.toFixed(3),
      hemiIntensity: +this.level.hemi.intensity.toFixed(3),
      fogColor: fog instanceof THREE.Fog ? `#${fog.color.getHexString()}` : null,
      fogNear: fog instanceof THREE.Fog ? +fog.near.toFixed(1) : null,
      fogFar: fog instanceof THREE.Fog ? +fog.far.toFixed(1) : null,
    };
  }

  private computeTarget(): number {
    if (this.mode === 'day') return 0;
    if (this.mode === 'night') return 1;
    return nightFactorForHour(this.hour);
  }

  /** En mode fixe, l'horloge se cale sur une heure cohérente avec
   *  l'éclairage (midi le jour, 22 h la nuit) ; en auto elle conserve
   *  l'heure courante. */
  private applyHourForMode(): void {
    if (this.mode === 'day') this.hour = 12;
    else if (this.mode === 'night') this.hour = 22;
  }

  /** Aligne le facteur nuit sur la cible et applique (debug déterministe). */
  private snap(): void {
    this.targetNight = this.computeTarget();
    this.nightFactor = this.targetNight;
    this.apply();
  }

  /** Pousse le facteur nuit dans le renderer, la scène et le niveau. */
  private apply(): void {
    const f = this.nightFactor;
    const amb = this.level.ambience;
    this.renderer.toneMappingExposure = THREE.MathUtils.lerp(amb.exposureDay, amb.exposureNight, f);
    this.scene.environmentIntensity = THREE.MathUtils.lerp(amb.envDay, amb.envNight, f);
    this.scene.backgroundIntensity = THREE.MathUtils.lerp(1, amb.backgroundNight, f);
    this.level.applyNightFactor(f);
  }
}
