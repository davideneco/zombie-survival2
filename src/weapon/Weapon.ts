import * as THREE from 'three/webgpu';
import { Input } from '../core/Input';
import { Player } from '../player/Player';
import { Level } from '../world/Level';
import { Targets } from '../game/Targets';
import { Effects } from './Effects';
import { AudioEngine } from '../audio/AudioEngine';
import { Hud } from '../ui/Hud';
import { flashTexture } from '../world/textures';
import { GameAssets } from '../world/assets';

const BASE_POS = new THREE.Vector3();

/**
 * Arme à feu hitscan avec viewmodel = modèle GLB (carabine style M4,
 * Poly Pizza / Google Poly, CC0), normalisé automatiquement :
 * axe le plus long → canon vers -Z, longueur 0.72 m, centré sur la
 * poignée. Recul à ressort, dispersion cumulative, visée ADS (clic
 * droit), rechargement animé, flash de bouche (mesh + lumière) posé
 * à l'extrémité du canon calculée depuis la bounding box.
 */
export class Weapon {
  readonly group = new THREE.Group();

  private readonly magSize = 30;
  private ammo = 30;
  private reserve = 180;
  private cooldown = 0;
  private reloadTimer = 0;
  private readonly reloadDuration = 1.9;
  private recoil = 0;
  private recoilVelocity = 0;
  private adsT = 0;
  private flashTimer = 0;
  private spread = 0;
  private time = 0;
  private prevReloadKey = false;

  private readonly muzzle = new THREE.Object3D();
  private flashMesh!: THREE.Mesh;
  private flashLight!: THREE.PointLight;
  private readonly raycaster = new THREE.Raycaster();

  private readonly hipPosition = new THREE.Vector3(0.32, -0.28, -0.62);
  private readonly adsPosition = new THREE.Vector3(0, -0.21, -0.5);

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly input: Input,
    private readonly player: Player,
    private readonly level: Level,
    private readonly targets: Targets,
    private readonly effects: Effects,
    private readonly audio: AudioEngine,
    private readonly hud: Hud,
    private readonly assets: GameAssets,
  ) {
    this.buildModel();
    this.group.position.copy(this.hipPosition);
    this.camera.add(this.group);
    this.hud.setAmmo(this.ammo, this.reserve);
  }

  private buildModel(): void {
    const proto = this.assets.models['weapon_m4'];

    if (proto) {
      const model = proto.clone(true);

      // 1) Orientation : l'axe le plus long devient l'axe du canon (-Z)
      let box = new THREE.Box3().setFromObject(model);
      let size = box.getSize(new THREE.Vector3());
      const longest =
        size.x >= size.y && size.x >= size.z ? 'x' : size.y >= size.z ? 'y' : 'z';
      if (longest === 'x') model.rotation.y = Math.PI / 2;
      else if (longest === 'y') model.rotation.x = -Math.PI / 2;
      model.updateMatrixWorld(true);

      // 2) Échelle : longueur totale 0.72 m
      box = new THREE.Box3().setFromObject(model);
      size = box.getSize(new THREE.Vector3());
      model.scale.setScalar(0.72 / Math.max(size.x, size.y, size.z));
      model.updateMatrixWorld(true);

      // 3) Centrage sur l'origine + léger recul vers la caméra (prise en main)
      box = new THREE.Box3().setFromObject(model);
      const center = box.getCenter(new THREE.Vector3());
      model.position.set(-center.x, -center.y, -center.z + 0.06);
      model.updateMatrixWorld(true);

      box = new THREE.Box3().setFromObject(model);
      this.group.add(model);

      // 4) Bouche du canon : extrémité avant (-Z), hauteur médiane du modèle
      this.muzzle.position.set(0, (box.min.y + box.max.y) / 2, box.min.z - 0.01);
    } else {
      console.warn('[Weapon] Modèle weapon_m4 manquant — placeholder');
      const placeholder = new THREE.Mesh(
        new THREE.BoxGeometry(0.07, 0.1, 0.5),
        new THREE.MeshStandardMaterial({ color: 0x333333 }),
      );
      this.group.add(placeholder);
      this.muzzle.position.set(0, 0, -0.3);
    }

    this.group.add(this.muzzle);

    // Flash de bouche (mesh + lumière)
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
  }

  update(dt: number, active: boolean): void {
    this.time += dt;
    this.cooldown = Math.max(this.cooldown - dt, 0);
    this.spread = Math.max(this.spread - dt * 0.05, 0);

    // --- Visée ADS (clic droit) ---
    const wantAds = active && this.input.rightDown && this.reloadTimer <= 0;
    this.adsT = THREE.MathUtils.damp(this.adsT, wantAds ? 1 : 0, 12, dt);
    const fov = THREE.MathUtils.lerp(75, 52, this.adsT);
    if (Math.abs(this.camera.fov - fov) > 0.01) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
    this.hud.setCrosshairVisible(this.adsT < 0.6);

    // --- Rechargement ---
    let reloadDip = 0;
    if (this.reloadTimer > 0) {
      this.reloadTimer -= dt;
      const progress = 1 - Math.max(this.reloadTimer, 0) / this.reloadDuration;
      reloadDip = Math.sin(progress * Math.PI);
      if (this.reloadTimer <= 0) {
        const taken = Math.min(this.magSize - this.ammo, this.reserve);
        this.ammo += taken;
        this.reserve -= taken;
        this.hud.setAmmo(this.ammo, this.reserve);
        this.hud.setReloading(false);
      }
    }

    // --- Tir (automatique) & reload manuel ---
    if (active && this.input.mouseDown && this.cooldown <= 0 && this.reloadTimer <= 0) {
      if (this.ammo > 0) this.shoot();
      else this.startReload();
    }
    const reloadKey = active && this.input.keys.has('KeyR');
    if (reloadKey && !this.prevReloadKey) this.startReload();
    this.prevReloadKey = reloadKey;

    // --- Recul : ressort amorti ---
    this.recoilVelocity += (0 - this.recoil) * 120 * dt;
    this.recoilVelocity *= Math.exp(-14 * dt);
    this.recoil += this.recoilVelocity * dt;

    // --- Flash de bouche ---
    if (this.flashTimer > 0) {
      this.flashTimer -= dt;
      if (this.flashTimer <= 0) {
        this.flashMesh.visible = false;
        this.flashLight.intensity = 0;
      }
    }

    // --- Pose de l'arme : base + ADS + sway + bob + recul + reload ---
    BASE_POS.lerpVectors(this.hipPosition, this.adsPosition, this.adsT);
    const swayX = Math.sin(this.time * 1.4) * 0.004 + Math.sin(this.time * 0.7) * 0.003;
    const swayY = Math.cos(this.time * 1.1) * 0.003;
    const speed = Math.hypot(this.player.velocity.x, this.player.velocity.z);
    const bob = this.player.onGround ? Math.min(speed / 8.4, 1) : 0;
    const bobScale = 1 - this.adsT * 0.7;
    const bobX = Math.cos(this.time * 9) * 0.012 * bob * bobScale;
    const bobY = Math.abs(Math.sin(this.time * 9)) * 0.01 * bob * bobScale;

    this.group.position.set(
      BASE_POS.x + swayX + bobX,
      BASE_POS.y + swayY + bobY - reloadDip * 0.14,
      BASE_POS.z + this.recoil * 0.05,
    );
    this.group.rotation.set(
      this.recoil * 0.1 + reloadDip * 0.35,
      swayX * 2,
      reloadDip * 0.7,
    );

    // Crosshair dynamique selon la dispersion
    this.hud.setSpread(6 + this.spread * 900 + (1 - this.adsT) * 4);
  }

  private shoot(): void {
    this.ammo--;
    this.cooldown = 0.095;
    this.recoilVelocity += 6;
    this.spread = Math.min(this.spread + 0.0045, 0.028);
    this.player.addRecoil(0.0045 + Math.random() * 0.002, (Math.random() - 0.5) * 0.003);
    this.hud.setAmmo(this.ammo, this.reserve);
    this.audio.gunshot();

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
      [...this.level.shootables, this.targets.group],
      true,
    );

    const muzzlePos = this.muzzle.getWorldPosition(new THREE.Vector3());
    let endPoint = origin.clone().addScaledVector(dir, 80);

    if (hits.length > 0) {
      const hit = hits[0];
      endPoint = hit.point.clone();
      const drone = this.targets.findDrone(hit.object);
      if (drone) {
        const destroyed = this.targets.hit(drone, 34);
        this.hud.hitmarker(destroyed);
      } else if (hit.face) {
        const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
        this.effects.impact(hit.point, normal);
        this.audio.impact();
      }
    }
    this.effects.tracer(muzzlePos, endPoint);
  }

  private startReload(): void {
    if (this.reloadTimer > 0 || this.ammo >= this.magSize || this.reserve <= 0) return;
    this.reloadTimer = this.reloadDuration;
    this.hud.setReloading(true);
    this.audio.reload();
  }

  reset(): void {
    this.ammo = this.magSize;
    this.reserve = 180;
    this.reloadTimer = 0;
    this.recoil = 0;
    this.recoilVelocity = 0;
    this.spread = 0;
    this.adsT = 0;
    this.hud.setAmmo(this.ammo, this.reserve);
    this.hud.setReloading(false);
  }
}
