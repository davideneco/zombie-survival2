import * as THREE from 'three/webgpu';
import { Effects } from '../weapon/Effects';
import { AudioEngine } from '../audio/AudioEngine';
import { GameAssets } from '../world/assets';
import { Level } from '../world/Level';

export interface Drone {
  group: THREE.Group;
  /** Matériaux clonés par drone (flash de touche individuel). */
  mats: THREE.MeshStandardMaterial[];
  /** Pivots de rotors (rotation sur place). */
  rotors: THREE.Object3D[];
  eye: THREE.Mesh | null;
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
 * Cibles mobiles : drones quadcopter (modèle GLB Poly Pizza / Google
 * Poly, CC-BY 3.0) avec rotors animés, œil émissif rouge et orientation
 * dans la direction de patrouille. 3 impacts pour détruire (100 PV,
 * 34 dégâts par balle), respawn aléatoire après 2,5 s.
 */
export class Targets {
  readonly group = new THREE.Group();
  readonly drones: Drone[] = [];

  constructor(
    scene: THREE.Scene,
    private readonly effects: Effects,
    private readonly audio: AudioEngine,
    private readonly onScore: (points: number) => void,
    assets: GameAssets,
    private readonly level?: Level,
  ) {
    const proto = assets.models['drone_quad'];
    const eyeGeo = new THREE.SphereGeometry(0.035, 12, 10);

    for (let i = 0; i < 6; i++) {
      const group = new THREE.Group();
      const mats: THREE.MeshStandardMaterial[] = [];
      const rotors: THREE.Object3D[] = [];
      let eye: THREE.Mesh | null = null;

      if (proto) {
        const model = proto.clone(true);

        // Matériaux clonés par drone (flash de touche individuel)
        model.traverse((o) => {
          const mesh = o as THREE.Mesh;
          if (mesh.isMesh) {
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            mesh.material = (mesh.material as THREE.Material).clone();
            mats.push(mesh.material as THREE.MeshStandardMaterial);
          }
        });

        // Échelle : plus grande dimension → 1.0 m, centré sur l'origine
        let box = new THREE.Box3().setFromObject(model);
        let size = box.getSize(new THREE.Vector3());
        model.scale.setScalar(1.0 / Math.max(size.x, size.y, size.z));
        model.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(model);
        const center = box.getCenter(new THREE.Vector3());
        model.position.set(-center.x, -center.y, -center.z);
        model.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(model);

        // Rotors : pivot au centre de chaque rotor pour tourner sur place.
        // Les nœuds rotor du GLB sont à l'origine avec leur géométrie en
        // coordonnées monde — on les replace dans un pivot centré.
        const rotorNodes: THREE.Object3D[] = [];
        model.traverse((o) => {
          if (/rotor/i.test(o.name)) rotorNodes.push(o);
        });
        const inv = new THREE.Matrix4().copy(model.matrixWorld).invert();
        for (const node of rotorNodes) {
          const rb = new THREE.Box3().setFromObject(node);
          const rc = rb.getCenter(new THREE.Vector3()).applyMatrix4(inv);
          const pivot = new THREE.Group();
          pivot.position.copy(rc);
          node.position.set(-rc.x, -rc.y, -rc.z);
          pivot.add(node);
          model.add(pivot);
          rotors.push(pivot);
        }

        group.add(model);

        // Œil émissif rouge à l'avant (-Z)
        eye = new THREE.Mesh(
          eyeGeo,
          new THREE.MeshStandardMaterial({
            color: 0x220000,
            emissive: 0xff2222,
            emissiveIntensity: 4,
          }),
        );
        eye.position.set(0, box.min.y + (box.max.y - box.min.y) * 0.45, box.min.z - 0.01);
        group.add(eye);
      }

      group.userData.droneIndex = i;
      this.group.add(group);

      const drone: Drone = {
        group,
        mats,
        rotors,
        eye,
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

    scene.add(this.group);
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
    drone.group.position.set(
      initialX,
      initialGroundY + drone.hoverHeight,
      initialZ,
    );
    drone.prevPos.copy(drone.group.position);
  }

  reset(): void {
    for (const d of this.drones) {
      d.hp = 100;
      d.alive = true;
      d.respawnTimer = 0;
      d.flash = 0;
      d.group.visible = true;
      for (const m of d.mats) m.emissive.setHex(0x000000);
      this.placeDrone(d, true);
    }
  }

  update(dt: number, time: number): void {
    for (const d of this.drones) {
      if (!d.alive) {
        d.respawnTimer -= dt;
        if (d.respawnTimer <= 0) {
          d.alive = true;
          d.hp = 100;
          d.group.visible = true;
          for (const m of d.mats) m.emissive.setHex(0x000000);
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
        d.group.rotation.y = Math.atan2(dx, dz);
      }

      d.group.position.set(nx, ny, nz);
      d.prevPos.set(nx, ny, nz);

      // Rotors
      for (const r of d.rotors) r.rotation.y += dt * 45;

      // Flash de touche (emissif rouge qui décroît)
      if (d.flash > 0) {
        d.flash -= dt;
        const k = Math.max(d.flash * 8, 0);
        for (const m of d.mats) m.emissive.setRGB(k, 0.04, 0.04);
      }
    }
  }

  /** Remonte la hiérarchie parente pour retrouver le drone touché. */
  findDrone(object: THREE.Object3D | null): Drone | null {
    let o: THREE.Object3D | null = object;
    while (o) {
      if (o.userData.droneIndex !== undefined) {
        return this.drones[o.userData.droneIndex as number];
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
      drone.group.visible = false;
      drone.respawnTimer = 2.5;
      this.effects.explosion(drone.group.position.clone());
      this.audio.explosion();
      this.onScore(100);
      return true;
    }
    this.audio.hit();
    return false;
  }
}
