import * as THREE from 'three/webgpu';
import { Input } from '../core/Input';
import { Level } from '../world/Level';
import { ZombieManager } from '../game/ZombieManager';
import { Effects } from './Effects';
import { AudioEngine } from '../audio/AudioEngine';
import { Hud } from '../ui/Hud';
import { PBRSet } from '../world/assets';
import { buildKnifeModel } from './ProceduralModels';

/** Portée du coup de couteau (mètres, depuis la caméra). */
const MELEE_RANGE = 2.2;
/** Dégâts de base du coup (multipliés par la zone de hitbox touchée). */
const MELEE_DAMAGE = 55;
/** Timeline du coup (secondes, temps de jeu) : armé → frappe → retour. */
const WINDUP = 0.16;
const SLASH = 0.16;
const RECOVER = 0.23;
const TOTAL = WINDUP + SLASH + RECOVER;
/** Instant de l'impact dans la frappe (le raycast de dégâts part ici). */
const IMPACT_TIME = WINDUP + 0.06;
/** Répit après un coup avant de pouvoir en redonner un. */
const COOLDOWN_AFTER = 0.35;

interface Pose {
  pos: THREE.Vector3;
  rot: THREE.Euler;
}

/**
 * Mêlée au couteau (phase 5) : touche V, couteau procédural (lame + garde,
 * ProceduralModels.ts), animation de coup en 3 temps et dégâts aux zombies
 * à courte portée via les hitbox existantes (mêmes multiplicateurs de zone
 * que les armes à feu). Pas de munitions, cooldown entre les coups.
 *
 * Le viewmodel de l'arme à feu est masqué pendant le coup (géré par
 * l'Arsenal via `busy`). Audio : l'AudioEngine (gelé) n'a ni whoosh de lame
 * ni son de contact chair — aucun appel, documenté ici.
 */
export class Melee {
  readonly group = new THREE.Group();

  private state: 'idle' | 'windup' | 'slash' | 'recover' = 'idle';
  private t = 0;
  private cooldown = 0;
  private hitDone = false;
  private readonly raycaster = new THREE.Raycaster();

  /**
   * Poses du viewmodel (espace caméra) : repos bas, armé haut-droite, fin de
   * frappe bas-gauche. Le balayage garde la lame inclinée vers le haut
   * (rotation.x positive tout du long) pour rester lisible à l'écran — une
   * lame qui pointerait droit dans l'écran au milieu du coup ne serait
   * qu'un trait vertical.
   */
  private static readonly POSE_LOW: Pose = {
    pos: new THREE.Vector3(0.28, -0.4, -0.44),
    rot: new THREE.Euler(0.1, -0.2, -0.1),
  };
  private static readonly POSE_UP: Pose = {
    pos: new THREE.Vector3(0.32, -0.2, -0.42),
    rot: new THREE.Euler(0.55, -0.5, -0.25),
  };
  private static readonly POSE_END: Pose = {
    pos: new THREE.Vector3(-0.08, -0.32, -0.5),
    rot: new THREE.Euler(0.35, 0.75, 0.35),
  };

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly input: Input,
    private readonly level: Level,
    private readonly zombies: ZombieManager,
    private readonly effects: Effects,
    private readonly audio: AudioEngine,
    private readonly hud: Hud,
    gunMetal: PBRSet,
  ) {
    this.group.add(buildKnifeModel(gunMetal));
    // Layer 1 = viewmodel : light rig dédié (Game.ts), comme les armes.
    this.group.traverse((o) => o.layers.enable(1));
    this.group.visible = false;
    this.camera.add(this.group);
  }

  /** True pendant l'animation d'un coup (l'arme à feu est alors masquée). */
  get busy(): boolean {
    return this.state !== 'idle';
  }

  update(dt: number, active: boolean): void {
    this.cooldown = Math.max(this.cooldown - dt, 0);

    // Appui lattché consommé dans TOUS les cas : un V enfoncé pendant un
    // coup ou une transition ne doit pas déclencher un coup surprise après.
    const pressed = this.input.consumePressed('KeyV');
    if (active && pressed && this.state === 'idle' && this.cooldown <= 0) {
      this.state = 'windup';
      this.t = 0;
      this.hitDone = false;
    }

    if (this.state === 'idle') return;
    this.t += dt;

    // --- Animation : interpolation de poses selon la phase ---
    if (this.t < WINDUP) {
      this.state = 'windup';
      this.lerpPose(Melee.POSE_LOW, Melee.POSE_UP, easeOutCubic(this.t / WINDUP));
    } else if (this.t < WINDUP + SLASH) {
      this.state = 'slash';
      const k = (this.t - WINDUP) / SLASH;
      this.lerpPose(Melee.POSE_UP, Melee.POSE_END, k * k); // accélère dans le coup
    } else {
      this.state = 'recover';
      const k = Math.min((this.t - WINDUP - SLASH) / RECOVER, 1);
      this.lerpPose(Melee.POSE_END, Melee.POSE_LOW, k * k * (3 - 2 * k)); // smoothstep
    }

    // --- Impact : raycast court via les hitbox zombies ---
    if (!this.hitDone && this.t >= IMPACT_TIME) {
      this.hitDone = true;
      this.strike();
    }

    if (this.t >= TOTAL) {
      this.state = 'idle';
      this.cooldown = COOLDOWN_AFTER;
    }
  }

  private lerpPose(a: Pose, b: Pose, k: number): void {
    this.group.position.lerpVectors(a.pos, b.pos, k);
    this.group.rotation.set(
      THREE.MathUtils.lerp(a.rot.x, b.rot.x, k),
      THREE.MathUtils.lerp(a.rot.y, b.rot.y, k),
      THREE.MathUtils.lerp(a.rot.z, b.rot.z, k),
    );
  }

  /**
   * Dégâts du coup : raycast depuis la caméra (portée courte) sur le niveau
   * et les zombies. Zombie touché → dégâts × multiplicateur de zone via
   * ZombieManager.hit (stagger, knockback, mort directionnelle : réutilisés
   * tels quels). Mur touché → impact de particules, comme un tir.
   */
  private strike(): void {
    const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const origin = this.camera.getWorldPosition(new THREE.Vector3());
    this.raycaster.set(origin, dir);
    this.raycaster.far = MELEE_RANGE;
    const hits = this.raycaster.intersectObjects(
      [...this.level.shootables, this.zombies.group],
      true,
    );
    if (hits.length === 0) return;
    const hit = hits[0];
    const hitInfo = this.zombies.findHit(hit.object);
    if (hitInfo) {
      const mult = hitInfo.zombie.config.hitZones[hitInfo.zone].multiplier;
      const killed = this.zombies.hit(hitInfo.zombie, MELEE_DAMAGE * mult, dir.x, dir.z);
      this.hud.hitmarker(killed, hitInfo.zone === 'head');
      // Pas de son de contact chair dans l'AudioEngine (audio gelé).
    } else if (hit.face) {
      // Normale monde de la face touchée — même calcul que Weapon.shoot
      // (compose avec la matrice d'instance sur les props instanciés).
      let worldMatrix = hit.object.matrixWorld;
      const instanced = hit.object as THREE.InstancedMesh;
      if (instanced.isInstancedMesh && hit.instanceId !== undefined) {
        const instanceMatrix = new THREE.Matrix4();
        instanced.getMatrixAt(hit.instanceId, instanceMatrix);
        worldMatrix = new THREE.Matrix4().multiplyMatrices(hit.object.matrixWorld, instanceMatrix);
      }
      const normal = hit.face.normal.clone().transformDirection(worldMatrix);
      this.effects.impact(hit.point, normal);
      this.audio.impact();
    }
  }

  reset(): void {
    this.state = 'idle';
    this.t = 0;
    this.cooldown = 0;
    this.hitDone = false;
    this.group.visible = false;
  }

  /** État de debug (tests headless). */
  getDebugState(): Record<string, unknown> {
    return {
      state: this.state,
      busy: this.busy,
      t: +this.t.toFixed(3),
      cooldown: +this.cooldown.toFixed(2),
    };
  }
}

/** ease-out cubique (armé : rapide puis posé). */
function easeOutCubic(k: number): number {
  return 1 - Math.pow(1 - k, 3);
}
