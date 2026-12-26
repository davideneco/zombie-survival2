import * as THREE from 'three/webgpu';
import { Input } from '../core/Input';
import { Player } from '../player/Player';
import { Level } from '../world/Level';
import { Targets } from '../game/Targets';
import { ZombieManager } from '../game/ZombieManager';
import { Effects } from './Effects';
import { AudioEngine } from '../audio/AudioEngine';
import { Hud } from '../ui/Hud';
import { flashTexture } from '../world/textures';
import { GameAssets } from '../world/assets';
import { WeaponConfig } from './WeaponConfig';
import { WeaponRig } from './WeaponRig';
import { buildProceduralWeaponModel } from './ProceduralModels';
import type { ShotInfo } from '../core/Coop';

const BASE_POS = new THREE.Vector3();
const ZERO = new THREE.Vector3();
const TMP_OFFSET = new THREE.Vector3();

/**
 * Arme à feu générique pilotée par une WeaponConfig (data-driven) :
 * viewmodel via WeaponRig (modèle GLB normalisé, pièces animables),
 * tir hitscan, recul à ressort, ADS, et timeline de reload animée :
 * chargeur qui tombe puis rentre, poignée de culasse tirée et relâchée,
 * culasse qui cycle à chaque tir et reste ouverte à vide.
 *
 * Pour ajouter une arme : nouvelle entrée dans WEAPONS + modèle GLB.
 */
export class Weapon {
  readonly group = new THREE.Group();

  /**
   * Hook co-op (phase 8) : appelé après chaque tir réel avec origine,
   * direction, point d'impact et dégâts. Null en solo — aucun effet.
   * Game le branche pour signaler les tirs au coéquipier (BroadcastChannel).
   */
  onShot: ((info: ShotInfo) => void) | null = null;

  private readonly rig: WeaponRig;
  private ammo: number;
  private reserve: number;
  private cooldown = 0;
  private reloadTimer = 0;
  private reloadElapsed = 0;
  private recoil = 0;
  private recoilVelocity = 0;
  private adsT = 0;
  private flashTimer = 0;
  private spread = 0;
  private time = 0;

  private readonly muzzle = new THREE.Object3D();
  private flashMesh!: THREE.Mesh;
  private flashLight!: THREE.PointLight;
  private readonly raycaster = new THREE.Raycaster();

  private readonly hipPosition: THREE.Vector3;
  private readonly adsPosition: THREE.Vector3;
  /** Rotation de base en hanche, fondue à zéro en ADS (défaut 0). */
  private readonly hipRotation: THREE.Vector3;
  /** Chute du chargeur au reload (mètres viewmodel) — configurable par arme. */
  private readonly magDrop: number;

  constructor(
    private readonly config: WeaponConfig,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly input: Input,
    private readonly player: Player,
    private readonly level: Level,
    private readonly targets: Targets,
    private readonly zombies: ZombieManager,
    private readonly effects: Effects,
    private readonly audio: AudioEngine,
    private readonly hud: Hud,
    assets: GameAssets,
  ) {
    this.ammo = config.magSize;
    // Économie survival : on ne démarre qu'avec la moitié de la réserve,
    // les caisses de munitions à ramasser complètent.
    this.reserve = Math.floor(config.reserveMax / 2);
    this.hipPosition = new THREE.Vector3(...config.hipPosition);
    this.adsPosition = new THREE.Vector3(...config.adsPosition);
    this.hipRotation = new THREE.Vector3(...(config.hipRotation ?? [0, 0, 0]));
    // 0,5 m = valeur historique du M4 ; la composante avant suit le même ratio.
    this.magDrop = config.reloadMagDrop ?? 0.5;

    // Modèle (GLB, puis modèle procédural si la config le prévoit, sinon
    // placeholder box) → rig normalisé
    let model = assets.models[config.modelKey];
    if (!model && config.procedural) {
      model = buildProceduralWeaponModel(config.procedural, assets.gunMetal);
    }
    if (!model) {
      console.warn(`[Weapon] Modèle "${config.modelKey}" manquant — placeholder`);
      const g = new THREE.Group();
      g.add(
        new THREE.Mesh(
          new THREE.BoxGeometry(0.07, 0.12, 0.5),
          new THREE.MeshStandardMaterial({ color: 0x343a42 }),
        ),
      );
      model = g;
    }
    this.rig = WeaponRig.fromModel(model, { targetLength: config.targetLength });
    this.group.add(this.rig.root);
    // Layer 1 = viewmodel : éclairé par le light rig dédié (Game.ts)
    // en plus de la lumière ambiante du niveau.
    this.rig.root.traverse((o) => o.layers.enable(1));

    // Bouche du canon + flash
    this.muzzle.position.copy(this.rig.muzzlePosition);
    this.group.add(this.muzzle);

    this.flashMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.16, 0.16),
      new THREE.MeshBasicMaterial({
        map: flashTexture(),
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    this.flashMesh.position.copy(this.muzzle.position);
    this.flashMesh.visible = false;
    this.group.add(this.flashMesh);

    this.flashLight = new THREE.PointLight(0xffb066, 0, 4, 2);
    this.flashLight.position.copy(this.muzzle.position);
    this.group.add(this.flashLight);

    this.group.position.copy(this.hipPosition);
    this.camera.add(this.group);
    this.syncHud();
  }

  /** Identifiant data-driven de l'arme (config, tests, HUD). */
  get id(): string {
    return this.config.id;
  }

  /** Nom affiché dans le HUD. */
  get displayName(): string {
    return this.config.name;
  }

  /** True pendant le rechargement (état conservé par arme, voir Arsenal). */
  get reloading(): boolean {
    return this.reloadTimer > 0;
  }

  /** Resynchronise le HUD (nom + munitions + indicateur de reload) — appelé
   *  à la construction et à chaque switch d'arme par l'Arsenal. */
  syncHud(): void {
    this.hud.setWeaponName(this.config.name);
    this.hud.setAmmo(this.ammo, this.reserve);
    this.hud.setReloading(this.reloadTimer > 0);
  }

  update(dt: number, active: boolean): void {
    this.time += dt;
    this.cooldown = Math.max(this.cooldown - dt, 0);
    this.spread = Math.max(this.spread - dt * 0.05, 0);

    // --- Visée ADS ---
    const wantAds = active && this.input.rightDown && this.reloadTimer <= 0;
    this.adsT = THREE.MathUtils.damp(this.adsT, wantAds ? 1 : 0, 12, dt);
    const fov = THREE.MathUtils.lerp(this.config.hipFov, this.config.adsFov, this.adsT);
    if (Math.abs(this.camera.fov - fov) > 0.01) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
    // Fondu du réticule lié à la montée de la visée : même valeur lissée
    // (adsT) que la pose de l'arme, donc le réticule s'efface exactement
    // quand les organes de visée arrivent au centre — pas de seuil brutal
    // qui clignote ni de désynchronisation au dé-visage.
    this.hud.setCrosshairOpacity(THREE.MathUtils.clamp(1 - this.adsT * 1.8, 0, 1));

    // --- Rechargement : progression et timeline d'animation ---
    let reloadDip = 0;
    if (this.reloadTimer > 0) {
      this.reloadTimer -= dt;
      this.reloadElapsed += dt;
      const p = Math.min(this.reloadElapsed / this.config.reloadDuration, 1);
      reloadDip = Math.sin(p * Math.PI);
      this.animateReload(p);
      if (this.reloadTimer <= 0) this.finishReload();
    }

    // --- Tir ---
    const mouseDown = active && this.input.mouseDown;
    const clickEdge = this.input.consumeClick();
    const triggerPulled = active && (this.config.auto ? mouseDown : clickEdge);
    if (triggerPulled && this.cooldown <= 0 && this.reloadTimer <= 0) {
      if (this.ammo > 0) this.shoot();
      else this.startReload();
    }
    // Rechargement manuel (appui lattché : jamais perdu, même à bas fps)
    if (active && this.input.consumePressed('KeyR')) this.startReload();

    // --- Recul : ressort amorti ---
    this.recoilVelocity += (0 - this.recoil) * 120 * dt;
    this.recoilVelocity *= Math.exp(-14 * dt);
    this.recoil += this.recoilVelocity * dt;

    // --- Culasse : suit le recul, reste ouverte à vide ---
    this.animateBolt();

    // --- Flash de bouche ---
    if (this.flashTimer > 0) {
      this.flashTimer -= dt;
      if (this.flashTimer <= 0) {
        this.flashMesh.visible = false;
        this.flashLight.intensity = 0;
      }
    }

    // --- Pose de l'arme : base + ADS + sway + bob + recul + tilt reload ---
    BASE_POS.lerpVectors(this.hipPosition, this.adsPosition, this.adsT);
    const swayX = Math.sin(this.time * 1.4) * 0.004 + Math.sin(this.time * 0.7) * 0.003;
    const swayY = Math.cos(this.time * 1.1) * 0.003;
    const speed = Math.hypot(this.player.velocity.x, this.player.velocity.z);
    const bob = this.player.onGround ? Math.min(speed / 8.4, 1) : 0;
    const bobScale = 1 - this.adsT * 0.7;
    const bobX = Math.cos(this.time * 9) * 0.012 * bob * bobScale;
    const bobY = Math.abs(Math.sin(this.time * 9)) * 0.01 * bob * bobScale;

    // Pose de reload : rotation.x NÉGATIVE = canon qui plonge ET puits de
    // chargeur qui pivote vers le joueur (pose classique FPS) — le chargeur
    // qui tombe reste ainsi dans le champ de la caméra.
    this.group.position.set(
      BASE_POS.x + swayX + bobX - reloadDip * 0.1,
      BASE_POS.y + swayY + bobY - reloadDip * 0.02,
      BASE_POS.z + this.recoil * 0.05,
    );
    this.group.rotation.set(
      this.recoil * 0.1 - reloadDip * 0.5 + this.hipRotation.x * (1 - this.adsT),
      swayX * 2 + reloadDip * 0.15 + this.hipRotation.y * (1 - this.adsT),
      reloadDip * 0.3 + this.hipRotation.z * (1 - this.adsT),
    );

    // Crosshair dynamique selon la dispersion
    this.hud.setSpread(6 + this.spread * 900 + (1 - this.adsT) * 4);
  }

  /**
   * Timeline de reload (p = progression 0..1) :
   * - 0.00-0.18 : chargeur en place, arme qui bascule
   * - 0.18-0.40 : le chargeur tombe (accélération gravitaire)
   * - 0.40-0.46 : chargeur invisible (nouveau sort de la poche)
   * - 0.46-0.72 : le nouveau chargeur remonte dans le puits
   * - 0.72-0.80 : claquement de mise en place (léger overshoot)
   * - 0.80-1.00 : poignée de culasse tirée puis relâchée (la culasse suit)
   */
  private animateReload(p: number): void {
    const mag = this.rig.parts.mag;
    if (mag) {
      if (p < 0.18) {
        mag.visible = true;
        this.rig.setPartOffset(mag, ZERO);
      } else if (p < 0.4) {
        // Chute du chargeur (ease-in quadratique = gravité)
        const k = (p - 0.18) / 0.22;
        const e = k * k;
        mag.visible = true;
        TMP_OFFSET.set(0, -this.magDrop * e, this.magDrop * 0.12 * e);
        this.rig.setPartOffset(mag, TMP_OFFSET);
      } else if (p < 0.46) {
        mag.visible = false;
      } else if (p < 0.72) {
        // Remontée du nouveau chargeur (ease-out cubique)
        const k = (p - 0.46) / 0.26;
        const e = 1 - Math.pow(1 - k, 3);
        mag.visible = true;
        TMP_OFFSET.set(0, -this.magDrop * (1 - e), this.magDrop * 0.12 * (1 - e));
        this.rig.setPartOffset(mag, TMP_OFFSET);
      } else if (p < 0.8) {
        // Claquement de mise en place (overshoot)
        const k = (p - 0.72) / 0.08;
        mag.visible = true;
        TMP_OFFSET.set(0, Math.sin(k * Math.PI) * 0.015, 0);
        this.rig.setPartOffset(mag, TMP_OFFSET);
      } else {
        mag.visible = true;
        this.rig.setPartOffset(mag, ZERO);
      }
    }

    // Poignée de culasse + culasse en fin de reload
    const chargingHandle = this.rig.parts.chargingHandle;
    const bolt = this.rig.parts.bolt;
    if (p >= 0.8) {
      const k = (p - 0.8) / 0.2;
      // Traction (0→0.45), maintenu (0.45→0.65), relâchement (0.65→1)
      let pull: number;
      if (k < 0.45) pull = k / 0.45;
      else if (k < 0.65) pull = 1;
      else pull = 1 - (k - 0.65) / 0.35;
      TMP_OFFSET.set(0, 0, 0.07 * pull);
      this.rig.setPartOffset(chargingHandle, TMP_OFFSET);
      TMP_OFFSET.set(0, 0, 0.05 * pull);
      this.rig.setPartOffset(bolt, TMP_OFFSET);
    } else if (chargingHandle) {
      this.rig.setPartOffset(chargingHandle, ZERO);
    }
  }

  /** Culasse : cycle avec le recul au tir, reste ouverte quand le chargeur est vide. */
  private animateBolt(): void {
    const bolt = this.rig.parts.bolt;
    if (!bolt) return;
    const p = this.reloadTimer > 0 ? this.reloadElapsed / this.config.reloadDuration : 0;
    if (this.reloadTimer > 0 && p >= 0.8) return; // géré par animateReload
    if (this.ammo === 0 && this.reloadTimer <= 0) {
      // Culasse ouverte (bolt hold-open) en attendant le reload
      TMP_OFFSET.set(0, 0, 0.05);
      this.rig.setPartOffset(bolt, TMP_OFFSET);
    } else {
      TMP_OFFSET.set(0, 0, this.recoil * 0.045);
      this.rig.setPartOffset(bolt, TMP_OFFSET);
    }
  }

  private shoot(): void {
    const c = this.config;
    this.ammo--;
    this.cooldown = c.fireInterval;
    this.recoilVelocity += c.recoilKick;
    this.spread = Math.min(this.spread + c.spreadPerShot, c.maxSpread);
    this.player.addRecoil(
      c.recoilPitch + Math.random() * c.recoilPitch * 0.4,
      (Math.random() - 0.5) * c.recoilYaw,
    );
    this.hud.setAmmo(this.ammo, this.reserve);
    this.audio.gunshot(c.sound);

    // Flash de bouche
    this.flashTimer = 0.05;
    this.flashMesh.visible = true;
    this.flashMesh.rotation.z = Math.random() * Math.PI * 2;
    const s = 0.8 + Math.random() * 0.5;
    this.flashMesh.scale.set(s, s, s);
    this.flashLight.intensity = 14;

    // Direction du tir avec dispersion (réduite en ADS)
    const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const spread = this.spread * (1 - this.adsT * 0.6);
    dir.x += (Math.random() - 0.5) * spread * 2;
    dir.y += (Math.random() - 0.5) * spread * 2;
    dir.z += (Math.random() - 0.5) * spread * 2;
    dir.normalize();

    const origin = this.camera.getWorldPosition(new THREE.Vector3());
    this.raycaster.set(origin, dir);
    this.raycaster.far = 120;
    const hits = this.raycaster.intersectObjects(
      [...this.level.shootables, this.targets.group, this.zombies.group],
      true,
    );

    const muzzlePos = this.muzzle.getWorldPosition(new THREE.Vector3());
    let endPoint = origin.clone().addScaledVector(dir, 80);

    if (hits.length > 0) {
      const hit = hits[0];
      endPoint = hit.point.clone();
      const hitInfo = this.zombies.findHit(hit.object);
      if (hitInfo) {
        // Multiplicateur de zone (tête ×2,5, jambes ×0,75…) — type COD
        const mult = hitInfo.zombie.config.hitZones[hitInfo.zone].multiplier;
        const killed = this.zombies.hit(hitInfo.zombie, c.damage * mult, dir.x, dir.z);
        this.hud.hitmarker(killed, hitInfo.zone === 'head');
      } else {
        // Drones instanciés : hit.instanceId = index du drone (voir Targets).
        const drone = this.targets.findDrone(hit.object, hit.instanceId);
        if (drone) {
          const destroyed = this.targets.hit(drone, c.damage);
          this.hud.hitmarker(destroyed);
        } else if (hit.face) {
          // Normale monde de la face touchée. Sur un InstancedMesh (props de
          // l'arène), face.normal est en espace géométrique : il faut composer
          // avec la matrice de l'instance (hit.instanceId), pas seulement
          // matrixWorld de l'objet, sinon le decal d'impact est mal orienté.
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
    }
    this.effects.tracer(muzzlePos, endPoint);

    // Co-op (phase 8) : signaler le tir au pair. Sans hook (solo) : no-op.
    this.onShot?.({ origin, dir, endPoint, damage: c.damage });
  }

  /** Ajoute des munitions en reserve (pickup) — plafonné à reserveMax. */
  addReserve(amount: number): void {
    this.reserve = Math.min(this.reserve + amount, this.config.reserveMax);
    this.hud.setAmmo(this.ammo, this.reserve);
  }

  private startReload(): void {
    if (this.reloadTimer > 0 || this.ammo >= this.config.magSize || this.reserve <= 0) return;
    this.reloadTimer = this.config.reloadDuration;
    this.reloadElapsed = 0;
    this.hud.setReloading(true);
    this.audio.reloadSequence(this.config.reloadDuration);
  }

  private finishReload(): void {
    const taken = Math.min(this.config.magSize - this.ammo, this.reserve);
    this.ammo += taken;
    this.reserve -= taken;
    this.hud.setAmmo(this.ammo, this.reserve);
    this.hud.setReloading(false);
    this.rig.resetParts();
  }

  reset(): void {
    this.ammo = this.config.magSize;
    this.reserve = Math.floor(this.config.reserveMax / 2);
    this.reloadTimer = 0;
    this.reloadElapsed = 0;
    this.recoil = 0;
    this.recoilVelocity = 0;
    this.spread = 0;
    this.adsT = 0;
    this.rig.resetParts();
    this.hud.setAmmo(this.ammo, this.reserve);
    this.hud.setReloading(false);
  }

  /** Tir unique de debug (tests headless) : passe par le vrai shoot(). */
  debugFireOnce(): void {
    if (this.ammo > 0 && this.reloadTimer <= 0) this.shoot();
  }

  /** État de debug (tests headless, debugging) — ne pas utiliser en gameplay. */
  getDebugState(): Record<string, unknown> {
    const mag = this.rig.parts.mag;
    const magRest = mag ? this.rig.restPositions.get(mag) : undefined;
    return {
      id: this.config.id,
      name: this.config.name,
      ammo: this.ammo,
      reserve: this.reserve,
      adsT: +this.adsT.toFixed(3),
      reloading: this.reloadTimer > 0,
      reloadProgress:
        this.reloadTimer > 0 ? this.reloadElapsed / this.config.reloadDuration : 0,
      magVisible: mag ? mag.visible : null,
      magOffsetY: mag && magRest ? +(mag.position.y - magRest.y).toFixed(4) : null,
      boltOffsetZ: this.rig.parts.bolt
        ? +(
            this.rig.parts.bolt.position.z -
            (this.rig.restPositions.get(this.rig.parts.bolt)?.z ?? 0)
          ).toFixed(4)
        : null,
    };
  }
}
