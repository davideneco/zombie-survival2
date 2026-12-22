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
 * Arme à feu hitscan avec viewmodel procédural (fusil d'assaut) dont le
 * métal utilise les maps PBR scannées, recul à ressort, dispersion
 * cumulative, visée ADS (clic droit), rechargement animé et flash de
 * bouche (mesh + lumière).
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

  private readonly hipPosition = new THREE.Vector3(0.34, -0.3, -0.55);
  private readonly adsPosition = new THREE.Vector3(0, -0.235, -0.42);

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
    // Métal de l'arme : maps PBR scannées (albédo + normal + ARM)
    const gun = this.assets.gunMetal;
    const metal = new THREE.MeshStandardMaterial({
      color: 0xa8aeb8,
      map: gun.map,
      normalMap: gun.normalMap,
      roughnessMap: gun.armMap,
      metalnessMap: gun.armMap,
      roughness: 1,
      metalness: 1,
      envMapIntensity: 1.4,
    });
    const polymer = new THREE.MeshStandardMaterial({
      color: 0x26292e,
      metalness: 0.2,
      roughness: 0.6,
      envMapIntensity: 0.8,
    });
    const accent = new THREE.MeshStandardMaterial({
      color: 0xb08d57,
      metalness: 1.0,
      roughness: 0.25,
      envMapIntensity: 1.4,
    });

    const add = (
      geo: THREE.BufferGeometry,
      mat: THREE.Material,
      x: number,
      y: number,
      z: number,
      rx = 0,
    ): THREE.Mesh => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.rotation.x = rx;
      this.group.add(m);
      return m;
    };

    // Corps, garde-main, canon, crosse
    add(new THREE.BoxGeometry(0.07, 0.1, 0.36), metal, 0, 0, 0);
    add(new THREE.BoxGeometry(0.062, 0.075, 0.24), polymer, 0, -0.005, -0.28);
    add(new THREE.CylinderGeometry(0.013, 0.013, 0.34, 12), metal, 0, 0.012, -0.44, Math.PI / 2);
    add(new THREE.BoxGeometry(0.05, 0.09, 0.2), polymer, 0, -0.01, 0.26);

    // Poignée et chargeur (légèrement inclinés)
    const grip = add(new THREE.BoxGeometry(0.042, 0.13, 0.055), polymer, 0, -0.11, 0.1);
    grip.rotation.x = -0.35;
    const mag = add(new THREE.BoxGeometry(0.038, 0.15, 0.075), metal, 0, -0.115, -0.06);
    mag.rotation.x = 0.12;

    // Viseur (point doré + anneau) et détail latéral
    add(new THREE.BoxGeometry(0.03, 0.03, 0.05), accent, 0, 0.065, -0.02);
    add(new THREE.TorusGeometry(0.018, 0.004, 8, 20), accent, 0, 0.085, -0.02);
    add(new THREE.BoxGeometry(0.075, 0.02, 0.12), accent, 0, 0.02, 0.05);

    // Bouche du canon
    this.muzzle.position.set(0, 0.012, -0.62);
    this.group.add(this.muzzle);

    // Flash de bouche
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
