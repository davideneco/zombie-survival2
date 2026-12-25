import * as THREE from 'three/webgpu';
import { Input } from '../core/Input';
import { Level } from '../world/Level';

const WISH_DIR = new THREE.Vector3();

/**
 * Tolérance de contact ("skin") : deux AABB qui se touchent exactement ne
 * sont PAS en collision. Sans elle, le contact franc compte comme une
 * intersection et le moindre déplacement latéral contre un mur déclenche
 * un snap sur un autre axe (téléportation au sommet du mur / sous le sol).
 */
const SKIN = 0.02;
/** Déplacement maximal par substep : évite le tunneling à bas fps. */
const MAX_SUBSTEP = 0.2;
/** Vide maximal sous les pieds pour rester "collé" au sol (descente de marches). */
const GROUND_SNAP = 0.08;
/** Hauteur maximale franchie par substep sur un MNT (anti-téléportation). */
const MAX_TERRAIN_STEP = 0.35;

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

  /** Santé du joueur (survival) : pas de régénération, les soins viendront
   *  en phase 2 (medkits). */
  readonly maxHealth = 100;
  health = this.maxHealth;

  get alive(): boolean {
    return this.health > 0;
  }

  /** Hauteur d’appui sous l’emprise, exposée pour les tests terrain. */
  get supportHeight(): number {
    return this.terrainHeight(this.position.x, this.position.z);
  }

  /** Inflige des dégâts. Retourne true si ce coup tue le joueur. */
  takeDamage(amount: number): boolean {
    if (!this.alive) return false;
    this.health = Math.max(this.health - amount, 0);
    return !this.alive;
  }

  /** Soigne le joueur (medkit) — plafonné à maxHealth. */
  heal(amount: number): void {
    if (!this.alive) return;
    this.health = Math.min(this.health + amount, this.maxHealth);
  }

  private readonly radius = 0.35;
  private readonly height = 1.8;
  readonly eyeHeight = 1.62;
  private readonly walkSpeed = 5.2;
  private readonly sprintSpeed = 8.4;
  private readonly jumpSpeed = 7.2;
  private readonly gravity = 20;
  private bobPhase = 0;
  private bobAmount = 0;
  /** Tampons réutilisés pour les candidats de la broadphase (pas d'allocation par frame). */
  private readonly nearbyAxis: number[] = [];
  private readonly nearbyGround: number[] = [];

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly input: Input,
    private readonly level: Level,
  ) {
    this.camera.rotation.order = 'YXZ';
    const start = level.playerStart;
    this.position.set(start.x, this.terrainHeight(start.x, start.z), start.z);
    this.yaw = level.playerYaw;
  }

  reset(): void {
    const start = this.level.playerStart;
    this.position.set(start.x, this.terrainHeight(start.x, start.z), start.z);
    this.velocity.set(0, 0, 0);
    this.yaw = this.level.playerYaw;
    this.pitch = 0;
    this.onGround = true;
    this.health = this.maxHealth;
  }

  addRecoil(pitchKick: number, yawKick: number): void {
    this.pitch = THREE.MathUtils.clamp(this.pitch + pitchKick, -1.45, 1.45);
    this.yaw += yawKick;
  }

  /** Hauteur d’appui sous l’emprise du joueur, pas seulement son centre. */
  private terrainHeight(x: number, z: number): number {
    const center = this.level.getGroundHeight(x, z);
    if (!this.level.hasTerrain) return center;
    const r = this.radius * 0.65;
    return Math.max(
      center,
      this.level.getGroundHeight(x + r, z),
      this.level.getGroundHeight(x - r, z),
      this.level.getGroundHeight(x, z + r),
      this.level.getGroundHeight(x, z - r),
    );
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
    // Intégration bornée à 50 ms de jeu, même quand debugSetTimeScale
    // accélère les tests : gravité et sondes de sol restent stables.
    const integrationSteps = Math.max(1, Math.ceil(dt / 0.05));
    const integrationDt = dt / integrationSteps;
    for (let step = 0; step < integrationSteps; step++) {
      this.velocity.y -= this.gravity * integrationDt;
      const previousPosition = this.position.clone();
      this.moveAxis('x', this.velocity.x * integrationDt);
      this.moveAxis('z', this.velocity.z * integrationDt);
      this.onGround = false;
      this.moveAxis('y', this.velocity.y * integrationDt);

      // Sonde de sol : contact stable et descente de petites marches.
      if (this.velocity.y <= 0) {
        const groundY = this.groundHeightBelow();
        if (groundY !== null) {
          const rise = groundY - this.position.y;
          const crossedFromAbove = previousPosition.y >= groundY - SKIN &&
            this.position.y <= groundY + GROUND_SNAP;
          const canSnap = this.position.y - groundY <= GROUND_SNAP &&
            (!this.level.hasTerrain || rise <= MAX_TERRAIN_STEP || crossedFromAbove);
          if (canSnap) {
            this.position.y = groundY;
            this.velocity.y = 0;
            this.onGround = true;
          }
        }
      }
      const floorY = this.terrainHeight(this.position.x, this.position.z);
      if (!this.level.hasTerrain) {
        // Chemin historique strict de l’arène.
        if (this.position.y <= floorY) {
          this.position.y = floorY;
          this.velocity.y = 0;
          this.onGround = true;
        }
      } else if (this.position.y < floorY) {
        const penetration = floorY - this.position.y;
        const crossedFromAbove = previousPosition.y >= floorY - SKIN;
        if (penetration <= MAX_TERRAIN_STEP || crossedFromAbove) {
          this.position.y = floorY;
          this.velocity.y = 0;
          this.onGround = true;
        } else {
          // Pente infranchissable : annuler le déplacement fautif plutôt
          // que de téléporter le joueur au sommet.
          this.position.copy(previousPosition);
          this.velocity.x = 0;
          this.velocity.z = 0;
          this.velocity.y = Math.min(this.velocity.y, 0);
        }
      }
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
   * Déplace le joueur sur un axe, découpé en substeps (anti-tunneling),
   * puis résout les collisions par "snapping" contre les Box3 du niveau.
   */
  private moveAxis(axis: 'x' | 'y' | 'z', amount: number): void {
    if (amount === 0) return;
    const steps = Math.max(1, Math.ceil(Math.abs(amount) / MAX_SUBSTEP));
    const step = amount / steps;
    for (let i = 0; i < steps; i++) this.stepAxis(axis, step);
  }

  /**
   * Un substep de déplacement + résolution. Règle d'or : on ne résout sur
   * un axe QUE si le joueur venait de l'extérieur de ce côté avant le pas
   * (vérification sur la position précédente). Sans cela, un simple contact
   * latéral avec un mur détecterait une "collision" sur les axes z et y et
   * téléporterait le joueur à l'extrémité du mur, à son sommet (6 m) ou
   * sous le sol. Tous les colliders candidats sont testés (pas de break) :
   * le snap le plus restrictif l'emporte.
   */
  private stepAxis(axis: 'x' | 'y' | 'z', amount: number): void {
    const prev = this.position[axis];
    this.position[axis] += amount;

    if (this.level.hasTerrain && axis !== 'y') {
      const floorY = this.terrainHeight(this.position.x, this.position.z);
      if (floorY - this.position.y > MAX_TERRAIN_STEP) {
        this.position[axis] = prev;
        this.velocity[axis] = 0;
        return;
      }
    }

    // Broadphase (phase 4) : seuls les colliders proches sont testés.
    // Pendant la boucle, seule la coordonnée de l'axe bouge et les
    // vérifications sur la position précédente bornent chaque snap entre
    // prev et prev + amount (à SKIN près) : la région interrogée couvre
    // toutes les positions atteignables. Le tri par index conserve l'ordre
    // de parcours d'origine — résultats strictement inchangés.
    const grid = this.level.colliderGrid;
    const candidates = this.nearbyAxis;
    candidates.length = 0;
    const p = this.position;
    const margin = this.radius + SKIN + 0.02;
    const minX = (axis === 'x' ? Math.min(prev, p.x) : p.x) - margin;
    const maxX = (axis === 'x' ? Math.max(prev, p.x) : p.x) + margin;
    const minZ = (axis === 'z' ? Math.min(prev, p.z) : p.z) - margin;
    const maxZ = (axis === 'z' ? Math.max(prev, p.z) : p.z) + margin;
    grid.query(minX, minZ, maxX, maxZ, grid.newStamp(), candidates);
    candidates.sort((a, b) => a - b);
    for (const index of candidates) {
      const c = this.level.colliders[index];
      if (!this.overlaps(c)) continue;

      if (axis === 'y') {
        if (amount < 0) {
          // Atterrissage : les pieds doivent avoir franchi le dessus du
          // collider pendant CE pas (ils étaient au-dessus avant).
          if (prev < c.max.y) continue;
          this.position.y = c.max.y;
          this.velocity.y = 0;
          this.onGround = true;
        } else {
          // Plafond : la tête devait être sous le dessous du collider.
          if (prev + this.height > c.min.y + SKIN) continue;
          this.position.y = c.min.y - this.height;
          this.velocity.y = Math.min(this.velocity.y, 0);
        }
      } else if (amount > 0) {
        if (prev + this.radius > c.min[axis] + SKIN) continue;
        this.position[axis] = c.min[axis] - this.radius;
        this.velocity[axis] = 0;
      } else {
        if (prev - this.radius < c.max[axis] - SKIN) continue;
        this.position[axis] = c.max[axis] + this.radius;
        this.velocity[axis] = 0;
      }
    }
  }

  /**
   * Chevauchement STRICT de l'AABB joueur (réduite de SKIN de chaque côté)
   * avec le collider : le contact franc n'est pas une collision.
   */
  private overlaps(c: THREE.Box3): boolean {
    const p = this.position;
    return (
      p.x - this.radius + SKIN < c.max.x &&
      p.x + this.radius - SKIN > c.min.x &&
      p.y + SKIN < c.max.y &&
      p.y + this.height - SKIN > c.min.y &&
      p.z - this.radius + SKIN < c.max.z &&
      p.z + this.radius - SKIN > c.min.z
    );
  }

  /**
   * Hauteur du sol sous les pieds : dessus le plus haut parmi les colliders
   * survolés et le sol de la map. Ne retourne que des surfaces situées sous
   * les pieds (à SKIN près) — jamais un plafond.
   */
  private groundHeightBelow(): number | null {
    const p = this.position;
    // L’arène renvoie 0 ; Romaniargues renvoie le MNT triangulé sous l’emprise.
    let best: number | null = this.terrainHeight(p.x, p.z);
    // Broadphase : la position ne bouge pas pendant la boucle, une requête
    // autour de l'emprise suffit (marge de sécurité 2 cm). L'ordre des
    // candidats n'importe pas ici : on garde le dessus le plus haut.
    const grid = this.level.colliderGrid;
    const candidates = this.nearbyGround;
    candidates.length = 0;
    const margin = this.radius + 0.02;
    grid.query(p.x - margin, p.z - margin, p.x + margin, p.z + margin, grid.newStamp(), candidates);
    for (const index of candidates) {
      const c = this.level.colliders[index];
      if (p.x + this.radius <= c.min.x || p.x - this.radius >= c.max.x) continue;
      if (p.z + this.radius <= c.min.z || p.z - this.radius >= c.max.z) continue;
      if (c.max.y > p.y + SKIN) continue; // surface au-dessus des pieds
      if (best === null || c.max.y > best) best = c.max.y;
    }
    return best;
  }
}
