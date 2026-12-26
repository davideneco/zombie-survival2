import * as THREE from 'three/webgpu';
import { Input } from '../core/Input';
import { Player } from '../player/Player';
import { Level } from '../world/Level';
import { Targets } from '../game/Targets';
import { ZombieManager } from '../game/ZombieManager';
import { Effects } from './Effects';
import { AudioEngine } from '../audio/AudioEngine';
import { Hud } from '../ui/Hud';
import { GameAssets } from '../world/assets';
import { WEAPONS } from './WeaponConfig';
import { Weapon } from './Weapon';
import { Melee } from './Melee';

/** Durées de la transition de switch (secondes, temps de jeu). */
const LOWER_DURATION = 0.16;
const RAISE_DURATION = 0.22;
/** Touches de switch direct, dans l'ordre de WEAPONS (1 = première arme). */
const SWITCH_KEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4'];

/**
 * Arsenal (phase 5) : possède une instance de Weapon par entrée de WEAPONS
 * (data-driven), gère le switch 1/2/… et molette avec transition courte
 * Lower/Raise, et orchestre la mêlée (V) qui masque l'arme à feu le temps
 * du coup.
 *
 * État par arme conservé : chaque Weapon garde ses munitions, son cooldown
 * et son rechargement ; une arme rangée n'est plus update (son reload est
 * suspendu, pas annulé) et le HUD est resynchronisé à chaque switch.
 * Seule l'arme active (ou en transition) est update : une arme rangée ne
 * touche ni la caméra (FOV) ni le HUD.
 */
export class Arsenal {
  readonly weapons: Weapon[] = [];
  readonly melee: Melee;

  private activeIndex = 0;
  private phase: 'idle' | 'lower' | 'raise' = 'idle';
  private phaseT = 0;
  private pendingIndex = 0;
  private gameVisible = true;

  constructor(
    camera: THREE.PerspectiveCamera,
    private readonly input: Input,
    player: Player,
    level: Level,
    targets: Targets,
    zombies: ZombieManager,
    effects: Effects,
    audio: AudioEngine,
    private readonly hud: Hud,
    assets: GameAssets,
  ) {
    for (const config of Object.values(WEAPONS)) {
      this.weapons.push(
        new Weapon(
          config,
          camera,
          input,
          player,
          level,
          targets,
          zombies,
          effects,
          audio,
          hud,
          assets,
        ),
      );
    }
    this.melee = new Melee(camera, input, level, zombies, effects, audio, hud, assets.gunMetal);
    this.active.syncHud();
    this.updateVisibility();
  }

  /** Arme actuellement en main. */
  get active(): Weapon {
    return this.weapons[this.activeIndex];
  }

  update(dt: number, active: boolean): void {
    // --- Demande de switch (touches 1/2… + molette, appuis lattchés) ---
    if (active) {
      let requested = -1;
      for (let i = 0; i < SWITCH_KEYS.length && i < this.weapons.length; i++) {
        if (this.input.consumePressed(SWITCH_KEYS[i])) requested = i;
      }
      const wheel = this.input.consumeWheel();
      if (wheel !== 0 && this.weapons.length > 1) {
        const dir = wheel > 0 ? 1 : -1;
        requested = (this.activeIndex + dir + this.weapons.length) % this.weapons.length;
      }
      // Refusé pendant une transition ou un coup de mêlée — l'appui est
      // consommé quand même : aucune action en file d'attente.
      if (requested >= 0 && requested !== this.activeIndex && this.phase === 'idle' && !this.melee.busy) {
        this.beginSwitch(requested);
      }
    }

    // --- Mêlée (V) : le coup en cours neutralise le tir de l'arme ---
    this.melee.update(dt, active && this.phase === 'idle');

    // --- Arme active + transition Lower/Raise ---
    if (this.phase === 'lower') {
      this.phaseT += dt / LOWER_DURATION;
      const w = this.active;
      w.update(dt, false);
      const k = Math.min(this.phaseT, 1);
      this.applyLowerPose(w, k * k); // ease-in : la descente accélère
      if (this.phaseT >= 1) {
        this.activeIndex = this.pendingIndex;
        this.phase = 'raise';
        this.phaseT = 0;
        this.active.syncHud();
      }
    } else if (this.phase === 'raise') {
      this.phaseT += dt / RAISE_DURATION;
      const w = this.active;
      w.update(dt, false);
      const k = 1 - Math.min(this.phaseT, 1);
      this.applyLowerPose(w, k * k); // ease-out : la remontée se pose
      if (this.phaseT >= 1) {
        this.phase = 'idle';
        this.applyLowerPose(w, 0);
      }
    } else {
      this.active.update(dt, active && !this.melee.busy);
    }

    this.updateVisibility();
  }

  /** Visibilité pilotée par l'état du jeu (menu/pause) — Game.loop. */
  setGameVisible(v: boolean): void {
    this.gameVisible = v;
    this.updateVisibility();
  }

  /** Caisse de munitions : recharge l'arme active (plafonné à sa reserveMax). */
  addReserve(amount: number): void {
    this.active.addReserve(amount);
  }

  reset(): void {
    for (const w of this.weapons) w.reset();
    this.activeIndex = 0;
    this.phase = 'idle';
    this.phaseT = 0;
    this.melee.reset();
    this.active.syncHud();
    this.updateVisibility();
  }

  private beginSwitch(index: number): void {
    this.pendingIndex = index;
    this.phase = 'lower';
    this.phaseT = 0;
    // L'indicateur de reload suit l'arme active : masqué pendant la
    // transition puis resynchronisé au swap (syncHud).
    this.hud.setReloading(false);
  }

  /**
   * Pose « arme baissée » : offset appliqué APRÈS l'update de l'arme (qui
   * réécrit la pose absolue chaque frame — pas d'accumulation). k = 1
   * baissée à fond, k = 0 en main. rotation.x négative = canon qui plonge
   * (même convention que le reload du Weapon).
   */
  private applyLowerPose(w: Weapon, k: number): void {
    if (k <= 0) return;
    w.group.position.y -= k * 0.3;
    w.group.position.x += k * 0.05;
    w.group.rotation.x -= k * 0.9;
    w.group.rotation.z += k * 0.2;
  }

  private updateVisibility(): void {
    // L'arme à feu est masquée pendant un coup de mêlée (le couteau prend
    // la main), et seule l'arme active est visible.
    const showWeapon = this.gameVisible && !this.melee.busy;
    for (let i = 0; i < this.weapons.length; i++) {
      this.weapons[i].group.visible = showWeapon && i === this.activeIndex;
    }
    this.melee.group.visible = this.gameVisible && this.melee.busy;
  }

  /** État de debug (tests headless). */
  getDebugState(): Record<string, unknown> {
    return {
      activeId: this.active.id,
      phase: this.phase,
      weapons: this.weapons.map((w) => w.getDebugState()),
      melee: this.melee.getDebugState(),
    };
  }
}
