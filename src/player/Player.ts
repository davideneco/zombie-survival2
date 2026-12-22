import * as THREE from 'three/webgpu';
import { Input } from '../core/Input';
import { Level } from '../world/Level';

const WISH_DIR = new THREE.Vector3();

/**
 * Contrôleur FPS : pointer lock, déplacement WASD/ZQSD (via e.code,
 * compatible AZERTY), sprint, saut, gravité, collisions AABB par axe
 * et head bob procédural.
 */
export class Player {
  readonly position = new THREE.Vector3(0, 0, 12);
  readonly velocity = new THREE.Vector3();
  yaw = 0;
  pitch = 0;
  onGround = true;

  private readonly radius = 0.35;
  private readonly height = 1.8;
  private readonly eyeHeight = 1.62;
  private readonly walkSpeed = 5.2;
  private readonly sprintSpeed = 8.4;
  private readonly jumpSpeed = 7.2;
  private readonly gravity = 20;
  private bobPhase = 0;
  private bobAmount = 0;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly input: Input,
    private readonly level: Level,
  ) {
    this.camera.rotation.order = 'YXZ';
  }

  reset(): void {
    this.position.set(0, 0, 12);
    this.velocity.set(0, 0, 0);
    this.yaw = 0;
    this.pitch = 0;
    this.onGround = true;
  }

  addRecoil(pitchKick: number, yawKick: number): void {
    this.pitch = THREE.MathUtils.clamp(this.pitch + pitchKick, -1.45, 1.45);
    this.yaw += yawKick;
  }

  update(dt: number): void {
    // --- Vision (souris capturée) ---
    const delta = this.input.consumeMouseDelta();
    const sensitivity = 0.0021;
    this.yaw -= delta.x * sensitivity;
    this.pitch = THREE.MathUtils.clamp(this.pitch - delta.y * sensitivity, -1.45, 1.45);

    // --- Direction de déplacement souhaitée ---
    const k = this.input.keys;
    const f = (k.has('KeyW') ? 1 : 0) - (k.has('KeyS') ? 1 : 0);
    const s = (k.has('KeyD') ? 1 : 0) - (k.has('KeyA') ? 1 : 0);
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    WISH_DIR.set(-sin * f + cos * s, 0, -cos * f - sin * s);
    if (WISH_DIR.lengthSq() > 0) WISH_DIR.normalize();

    const speed = k.has('ShiftLeft') || k.has('ShiftRight') ? this.sprintSpeed : this.walkSpeed;
    const accel = this.onGround ? 14 : 4;
    this.velocity.x = THREE.MathUtils.damp(this.velocity.x, WISH_DIR.x * speed, accel, dt);
    this.velocity.z = THREE.MathUtils.damp(this.velocity.z, WISH_DIR.z * speed, accel, dt);

    // --- Saut & gravité ---
    if (k.has('Space') && this.onGround) {
      this.velocity.y = this.jumpSpeed;
      this.onGround = false;
    }
    this.velocity.y -= this.gravity * dt;

    // --- Intégration avec collisions, axe par axe ---
    this.moveAxis('x', this.velocity.x * dt);
    this.moveAxis('z', this.velocity.z * dt);
    this.onGround = false;
    this.moveAxis('y', this.velocity.y * dt);
    if (this.position.y <= 0) {
      this.position.y = 0;
      this.velocity.y = 0;
      this.onGround = true;
    }

    // --- Caméra avec head bob ---
    const horizSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    const moving = this.onGround && horizSpeed > 0.5;
    this.bobPhase += dt * horizSpeed * 1.6;
    const targetBob = moving ? Math.min(horizSpeed / this.sprintSpeed, 1) : 0;
    this.bobAmount = THREE.MathUtils.damp(this.bobAmount, targetBob, 8, dt);
    const bobY = Math.abs(Math.sin(this.bobPhase)) * 0.05 * this.bobAmount;
    const bobX = Math.cos(this.bobPhase * 0.5) * 0.03 * this.bobAmount;

    this.camera.position.set(
      this.position.x + bobX * cos,
      this.position.y + this.eyeHeight + bobY,
      this.position.z - bobX * sin,
    );
    this.camera.rotation.set(this.pitch, this.yaw, 0);
  }

  /**
   * Déplace le joueur sur un axe puis résout les collisions par
   * "snapping" contre les Box3 du niveau (pas de réversion : le joueur
   * reste exactement au contact de la surface).
   */
  private moveAxis(axis: 'x' | 'y' | 'z', amount: number): void {
    if (amount === 0) return;
    this.position[axis] += amount;

    // AABB du joueur légèrement rétrécie (tolérance de 5 cm) pour ne pas
    // accrocher le sol lors des déplacements latéraux.
    const box = new THREE.Box3(
      new THREE.Vector3(
        this.position.x - this.radius,
        this.position.y + 0.05,
        this.position.z - this.radius,
      ),
      new THREE.Vector3(
        this.position.x + this.radius,
        this.position.y + this.height - 0.05,
        this.position.z + this.radius,
      ),
    );

    for (const c of this.level.colliders) {
      if (!box.intersectsBox(c)) continue;
      if (axis === 'y') {
        if (amount < 0) {
          this.position.y = c.max.y;
          this.onGround = true;
        } else {
          this.position.y = c.min.y - this.height;
        }
        this.velocity.y = 0;
      } else {
        if (amount > 0) this.position[axis] = c.min[axis] - this.radius;
        else this.position[axis] = c.max[axis] + this.radius;
        this.velocity[axis] = 0;
      }
      break;
    }
  }
}
