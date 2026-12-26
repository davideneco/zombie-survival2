import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Effects } from '../weapon/Effects';
import { AudioEngine } from '../audio/AudioEngine';
import { GameAssets } from '../world/assets';
import { Level } from '../world/Level';

export interface Drone {
  /** Position monde courante (compose les matrices d'instance). */
  position: THREE.Vector3;
  /** Orientation courante (yaw, direction de patrouille). */
  yaw: number;
  hp: number;
  alive: boolean;
  respawnTimer: number;
  flash: number;
  base: THREE.Vector3;
  prevPos: THREE.Vector3;
  phase: number;
  orbitRadius: number;
  orbitSpeed: number;
  hoverHeight: number;
}

/**
 * Matrice d'instance d'un drone détruit : translatée très bas, hors de
 * portée de tout rayon (far = 120 m). On évite l'échelle nulle, dont la
 * matrice non inversible produirait des NaN dans le raycast instancié.
 */
const HIDDEN_MATRIX = new THREE.Matrix4().makeTranslation(0, -10000, 0);

/** Nombre de drones (capacité des InstancedMesh). */
const DRONE_COUNT = 6;

/**
 * Cibles mobiles : drones quadcopter (modèle GLB Poly Pizza / Google
 * Poly, CC-BY 3.0) avec rotors animés, œil émissif rouge et orientation
 * dans la direction de patrouille. 3 impacts pour détruire (100 PV,
 * 34 dégâts par balle), respawn aléatoire après 2,5 s.
 *
 * Perf (phase 4) : les éléments répétitifs sont instanciés — 1
 * InstancedMesh pour le corps fusionné, 1 par rotor et 1 pour les yeux,
 * soit 6 draw calls par passage au lieu de 42 (7 meshes × 6 drones).
 * L'index d'instance est l'index du drone : le raycast des tirs retombe
 * sur le bon drone via hit.instanceId. Le flash de touche, avant porté
 * par des matériaux clonés par drone, utilise instanceColor (teinte
 * rouge multiplicative au lieu d'un émissif additif).
 */
export class Targets {
  readonly group = new THREE.Group();
  readonly drones: Drone[] = [];

  /** Corps fusionné (toutes les parties hors rotors, même matériau). */
  private bodyMesh: THREE.InstancedMesh | null = null;
  /** Un InstancedMesh par rotor (géométries distinctes) + centre de rotation. */
  private readonly rotorMeshes: { mesh: THREE.InstancedMesh; center: THREE.Vector3 }[] = [];
  private eyeMesh: THREE.InstancedMesh | null = null;
  /** Décalage local de l'œil dans l'espace drone normalisé. */
  private readonly eyeOffset = new THREE.Vector3();
  /** Angle global des rotors : tous tournent à dt × 45, comme avant. */
  private rotorAngle = 0;
  /**
   * Sphère englobante monde commune aux InstancedMesh, recalculée à
   * chaque frame sur les drones VIVANTS uniquement (les instances masquées
   * à -10000 m ne doivent pas la gonfler). Sert au culling frustum et à
   * l'early-out du raycast instancié. Les InstancedMesh sont à l'identité
   * dans la scène : la sphère monde s'applique telle quelle.
   */
  private readonly boundsSphere = new THREE.Sphere(new THREE.Vector3(0, -10000, 0), 0);

  private readonly dummy = new THREE.Object3D();
  private readonly tmpMatrix = new THREE.Matrix4();
  private readonly tmpColor = new THREE.Color();

  constructor(
    scene: THREE.Scene,
    private readonly effects: Effects,
    private readonly audio: AudioEngine,
    private readonly onScore: (points: number) => void,
    assets: GameAssets,
    private readonly level?: Level,
  ) {
    const proto = assets.models['drone_quad'];

    if (proto) {
      this.buildInstancedMeshes(proto);
    }

    for (let i = 0; i < DRONE_COUNT; i++) {
      const drone: Drone = {
        position: new THREE.Vector3(),
        yaw: 0,
        hp: 100,
        alive: true,
        respawnTimer: 0,
        flash: 0,
        base: new THREE.Vector3(),
        prevPos: new THREE.Vector3(),
        phase: Math.random() * Math.PI * 2,
        orbitRadius: 2 + Math.random() * 4,
        orbitSpeed: 0.25 + Math.random() * 0.35,
        hoverHeight: 1.4 + Math.random() * 2.2,
      };
      this.drones.push(drone);
      this.placeDrone(drone, true);
    }

    // Matrices valides dès la première frame rendue.
    this.syncInstances();
    scene.add(this.group);
  }

  /**
   * Extrait du prototype les géométries partagées et construit les
   * InstancedMesh. La normalisation historique est bake dans les
   * géométries : échelle (plus grande dimension → 1 m) puis centrage sur
   * l'origine, à l'identique de l'ancien modèle enfant par drone.
   */
  private buildInstancedMeshes(proto: THREE.Group): void {
    proto.updateMatrixWorld(true);
    const invProto = new THREE.Matrix4().copy(proto.matrixWorld).invert();

    // Échelle de normalisation calculée sur la boîte du modèle brut.
    const rawBox = new THREE.Box3().setFromObject(proto);
    const rawSize = rawBox.getSize(new THREE.Vector3());
    const s = 1.0 / Math.max(rawSize.x, rawSize.y, rawSize.z);
    const scaledBox = rawBox.clone().applyMatrix4(new THREE.Matrix4().makeScale(s, s, s));
    const center = scaledBox.getCenter(new THREE.Vector3());
    // raw → espace drone normalisé : s × v - center
    const bake = new THREE.Matrix4()
      .makeTranslation(-center.x, -center.y, -center.z)
      .multiply(new THREE.Matrix4().makeScale(s, s, s));
    // Boîte finale (scaled + centrée) : pilote la position de l'œil.
    const finalBox = scaledBox.clone().translate(center.clone().negate());
    this.eyeOffset.set(
      0,
      finalBox.min.y + (finalBox.max.y - finalBox.min.y) * 0.45,
      finalBox.min.z - 0.01,
    );

    // --- Corps : fusion des meshes hors rotors (même matériau GLB) ---
    const bodyGeos: THREE.BufferGeometry[] = [];
    let bodyMaterial: THREE.Material | null = null;
    // --- Rotors : géométrie centrée sur son centre + centre normalisé ---
    const rotorParts: { geo: THREE.BufferGeometry; center: THREE.Vector3 }[] = [];
    const relative = new THREE.Matrix4();
    proto.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const geo = mesh.geometry.clone();
      relative.multiplyMatrices(invProto, mesh.matrixWorld);
      geo.applyMatrix4(relative);
      geo.applyMatrix4(bake);
      if (/rotor/i.test(o.name)) {
        geo.computeBoundingBox();
        const c = geo.boundingBox!.getCenter(new THREE.Vector3());
        // Centrée à l'origine : la rotation d'instance se fait sur place.
        geo.translate(-c.x, -c.y, -c.z);
        rotorParts.push({ geo, center: c });
      } else {
        bodyMaterial = mesh.material as THREE.Material;
        // Attributs normalisés : mergeGeometries exige le même jeu partout.
        for (const name of Object.keys(geo.attributes)) {
          if (name !== 'position' && name !== 'normal' && name !== 'uv') {
            geo.deleteAttribute(name);
          }
        }
        bodyGeos.push(geo);
      }
    });
    if (bodyGeos.length === 0 || !bodyMaterial) return;
    const bodyGeo =
      bodyGeos.length === 1 ? bodyGeos[0] : mergeGeometries(bodyGeos, false);
    if (!bodyGeo) return;

    const makeInstanced = (
      geo: THREE.BufferGeometry,
      material: THREE.Material,
    ): THREE.InstancedMesh => {
      const mesh = new THREE.InstancedMesh(geo, material, DRONE_COUNT);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      // Le culling repose sur boundsSphere (recalculée à chaque frame dans
      // syncInstances) : une bounding sphere par défaut serait obsolète dès
      // que les instances bougent.
      // instanceColor initialisé tout de suite (évite une recompilation
      // de shader au premier flash) ; blanc = rendu inchangé.
      for (let i = 0; i < DRONE_COUNT; i++) {
        mesh.setMatrixAt(i, HIDDEN_MATRIX);
        mesh.setColorAt(i, this.tmpColor.setRGB(1, 1, 1));
      }
      this.group.add(mesh);
      return mesh;
    };

    this.bodyMesh = makeInstanced(bodyGeo, bodyMaterial);
    for (const part of rotorParts) {
      this.rotorMeshes.push({
        mesh: makeInstanced(part.geo, bodyMaterial),
        center: part.center,
      });
    }

    // Œil émissif rouge à l'avant (-Z), partagé entre drones.
    const eyeGeo = new THREE.SphereGeometry(0.035, 12, 10);
    const eyeMat = new THREE.MeshStandardMaterial({
      color: 0x220000,
      emissive: 0xff2222,
      emissiveIntensity: 4,
    });
    this.eyeMesh = makeInstanced(eyeGeo, eyeMat);
  }

  private placeDrone(drone: Drone, initial = false): void {
    const angle = Math.random() * Math.PI * 2;
    const radius = initial ? 6 + Math.random() * 8 : 5 + Math.random() * 9;
    if (this.level && this.level.mapId !== 'arena') {
      const center = this.level.targetCenter;
      const maxRadius = this.level.targetRadius;
      const x = center.x + Math.cos(angle) * Math.min(radius, maxRadius);
      const z = center.z + Math.sin(angle) * Math.min(radius, maxRadius);
      drone.base.set(x, this.level.getGroundHeight(x, z), z);
    } else {
      // Trajectoire historique de l’arène, conservée à l’identique.
      drone.base.set(Math.cos(angle) * radius, 0, Math.sin(angle) * radius - 2);
      drone.base.x = THREE.MathUtils.clamp(drone.base.x, -15, 15);
      drone.base.z = THREE.MathUtils.clamp(drone.base.z, -15, 15);
    }
    drone.phase = Math.random() * Math.PI * 2;

    // Position initiale immédiate (évite un saut de rotation au 1er frame)
    const a = drone.phase;
    const initialX = drone.base.x + Math.cos(a) * drone.orbitRadius;
    const initialZ = drone.base.z + Math.sin(a) * drone.orbitRadius;
    const initialGroundY = this.level && this.level.mapId !== 'arena'
      ? this.level.getGroundHeight(initialX, initialZ)
      : drone.base.y;
    drone.position.set(
      initialX,
      initialGroundY + drone.hoverHeight,
      initialZ,
    );
    drone.prevPos.copy(drone.position);
  }

  reset(): void {
    for (const d of this.drones) {
      d.hp = 100;
      d.alive = true;
      d.respawnTimer = 0;
      d.flash = 0;
      this.placeDrone(d, true);
    }
    this.syncInstances();
  }

  update(dt: number, time: number): void {
    // Angle global des rotors (tous identiques, comme les pivots d'avant).
    this.rotorAngle += dt * 45;

    for (const d of this.drones) {
      if (!d.alive) {
        d.respawnTimer -= dt;
        if (d.respawnTimer <= 0) {
          d.alive = true;
          d.hp = 100;
          d.flash = 0;
          this.placeDrone(d);
        }
        continue;
      }

      const a = time * d.orbitSpeed + d.phase;
      const nx = d.base.x + Math.cos(a) * d.orbitRadius;
      const nz = d.base.z + Math.sin(a) * d.orbitRadius;
      const groundY = this.level && this.level.mapId !== 'arena'
        ? this.level.getGroundHeight(nx, nz)
        : d.base.y;
      const ny = groundY + d.hoverHeight + Math.sin(time * 1.7 + d.phase) * 0.25;

      // Orientation dans la direction de déplacement (plan horizontal)
      const dx = nx - d.prevPos.x;
      const dz = nz - d.prevPos.z;
      if (dx * dx + dz * dz > 1e-6) {
        d.yaw = Math.atan2(dx, dz);
      }

      d.position.set(nx, ny, nz);
      d.prevPos.set(nx, ny, nz);

      // Flash de touche (décroissance) — la teinte est appliquée dans
      // syncInstances via instanceColor.
      if (d.flash > 0) {
        d.flash -= dt;
      }
    }

    this.syncInstances();
  }

  /** Compose les matrices d'instance de tous les drones (corps, rotors, yeux). */
  private syncInstances(): void {
    if (!this.bodyMesh) return;
    const dummy = this.dummy;
    for (let i = 0; i < this.drones.length; i++) {
      const d = this.drones[i];
      if (!d.alive) {
        this.bodyMesh.setMatrixAt(i, HIDDEN_MATRIX);
        for (const r of this.rotorMeshes) r.mesh.setMatrixAt(i, HIDDEN_MATRIX);
        if (this.eyeMesh) this.eyeMesh.setMatrixAt(i, HIDDEN_MATRIX);
        continue;
      }

      dummy.position.copy(d.position);
      dummy.rotation.set(0, d.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      const base = dummy.matrix;
      this.bodyMesh.setMatrixAt(i, base);

      if (this.eyeMesh) {
        this.tmpMatrix.makeTranslation(this.eyeOffset.x, this.eyeOffset.y, this.eyeOffset.z);
        this.tmpMatrix.premultiply(base);
        this.eyeMesh.setMatrixAt(i, this.tmpMatrix);
      }

      // Rotors : T(centre) × R_y(angle global), composés avec le drone.
      for (const r of this.rotorMeshes) {
        this.tmpMatrix.makeRotationY(this.rotorAngle);
        this.tmpMatrix.setPosition(r.center);
        this.tmpMatrix.premultiply(base);
        r.mesh.setMatrixAt(i, this.tmpMatrix);
      }

      // Flash de touche : teinte rouge multiplicative (instanceColor).
      // k décroît de ~0,96 à 0 en 0,12 s, comme l'ancien émissif.
      const k = d.flash > 0 ? Math.max(d.flash * 8, 0) : 0;
      this.tmpColor.setRGB(1 + k * 3, 1 - k, 1 - k);
      this.bodyMesh.setColorAt(i, this.tmpColor);
      for (const r of this.rotorMeshes) r.mesh.setColorAt(i, this.tmpColor);
    }

    this.bodyMesh.instanceMatrix.needsUpdate = true;
    if (this.bodyMesh.instanceColor) this.bodyMesh.instanceColor.needsUpdate = true;
    for (const r of this.rotorMeshes) {
      r.mesh.instanceMatrix.needsUpdate = true;
      if (r.mesh.instanceColor) r.mesh.instanceColor.needsUpdate = true;
    }
    if (this.eyeMesh) this.eyeMesh.instanceMatrix.needsUpdate = true;

    this.updateBoundsSphere();
  }

  /** Recalcule la sphère englobante commune sur les drones vivants. */
  private updateBoundsSphere(): void {
    const c = this.boundsSphere.center;
    c.set(0, 0, 0);
    let n = 0;
    for (const d of this.drones) {
      if (!d.alive) continue;
      c.add(d.position);
      n++;
    }
    if (n === 0) {
      // Aucun drone vivant : sphère dégénérée hors du monde → toujours cullée.
      c.set(0, -10000, 0);
      this.boundsSphere.radius = 0;
    } else {
      c.multiplyScalar(1 / n);
      let r2 = 0;
      for (const d of this.drones) {
        if (!d.alive) continue;
        r2 = Math.max(r2, d.position.distanceToSquared(c));
      }
      // Marge : demi-diagonale du drone (~0,9 m, rotors comprises).
      this.boundsSphere.radius = Math.sqrt(r2) + 1.2;
    }
    if (this.bodyMesh) this.bodyMesh.boundingSphere = this.boundsSphere;
    for (const r of this.rotorMeshes) r.mesh.boundingSphere = this.boundsSphere;
    if (this.eyeMesh) this.eyeMesh.boundingSphere = this.boundsSphere;
  }

  /**
   * Retrouve le drone touché. Sur un InstancedMesh, l'index d'instance
   * EST l'index du drone (une instance par drone et par élément) ; le
   * repli hiérarchique couvre d'éventuels objets unitaires.
   */
  findDrone(object: THREE.Object3D | null, instanceId?: number): Drone | null {
    if (object && instanceId !== undefined && (object as THREE.InstancedMesh).isInstancedMesh) {
      return this.drones[instanceId] ?? null;
    }
    let o: THREE.Object3D | null = object;
    while (o) {
      if (o.userData.droneIndex !== undefined) {
        return this.drones[o.userData.droneIndex as number] ?? null;
      }
      o = o.parent;
    }
    return null;
  }

  /** @returns true si le drone est détruit par ce coup. */
  hit(drone: Drone, damage: number): boolean {
    if (!drone.alive) return false;
    drone.hp -= damage;
    drone.flash = 0.12;
    if (drone.hp <= 0) {
      drone.alive = false;
      drone.respawnTimer = 2.5;
      this.effects.explosion(drone.position.clone());
      this.audio.explosion();
      this.onScore(100);
      return true;
    }
    this.audio.hit();
    return false;
  }
}
