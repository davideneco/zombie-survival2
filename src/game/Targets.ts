import * as THREE from 'three/webgpu';
import { Effects } from '../weapon/Effects';
import { AudioEngine } from '../audio/AudioEngine';

export interface Drone {
  group: THREE.Group;
  body: THREE.Mesh;
  ring: THREE.Mesh;
  hp: number;
  alive: boolean;
  respawnTimer: number;
  flash: number;
  base: THREE.Vector3;
  phase: number;
  orbitRadius: number;
  orbitSpeed: number;
  hoverHeight: number;
}

/**
 * Cibles mobiles : drones métalliques avec anneau émissif cyan qui
 * patrouillent en orbite. 3 impacts pour détruire (100 PV, 34 dégâts
 * par balle), respawn aléatoire après 2,5 s.
 */
export class Targets {
  readonly group = new THREE.Group();
  readonly drones: Drone[] = [];

  constructor(
    scene: THREE.Scene,
    private readonly effects: Effects,
    private readonly audio: AudioEngine,
    private readonly onScore: (points: number) => void,
  ) {
    const bodyGeo = new THREE.SphereGeometry(0.28, 24, 18);
    const ringGeo = new THREE.TorusGeometry(0.4, 0.022, 10, 40);
    const eyeGeo = new THREE.SphereGeometry(0.07, 12, 10);

    for (let i = 0; i < 6; i++) {
      const group = new THREE.Group();

      const body = new THREE.Mesh(
        bodyGeo,
        new THREE.MeshStandardMaterial({
          color: 0x9aa0a8,
          metalness: 0.9,
          roughness: 0.28,
          emissive: 0x000000,
        }),
      );
      body.castShadow = true;
      group.add(body);

      const eye = new THREE.Mesh(
        eyeGeo,
        new THREE.MeshStandardMaterial({
          color: 0x220000,
          emissive: 0xff2222,
          emissiveIntensity: 3,
        }),
      );
      eye.position.set(0, 0, 0.26);
      group.add(eye);

      const ring = new THREE.Mesh(
        ringGeo,
        new THREE.MeshStandardMaterial({
          color: 0x062a33,
          emissive: 0x25d7ff,
          emissiveIntensity: 2.2,
          metalness: 0.6,
          roughness: 0.4,
        }),
      );
      ring.rotation.x = Math.PI / 2;
      group.add(ring);

      group.userData.droneIndex = i;
      this.group.add(group);

      const drone: Drone = {
        group,
        body,
        ring,
        hp: 100,
        alive: true,
        respawnTimer: 0,
        flash: 0,
        base: new THREE.Vector3(),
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
    drone.base.set(Math.cos(angle) * radius, 0, Math.sin(angle) * radius - 2);
    drone.base.x = THREE.MathUtils.clamp(drone.base.x, -15, 15);
    drone.base.z = THREE.MathUtils.clamp(drone.base.z, -15, 15);
    drone.phase = Math.random() * Math.PI * 2;
  }

  reset(): void {
    for (const d of this.drones) {
      d.hp = 100;
      d.alive = true;
      d.respawnTimer = 0;
      d.flash = 0;
      d.group.visible = true;
      (d.body.material as THREE.MeshStandardMaterial).emissive.setHex(0x000000);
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
          this.placeDrone(d);
        }
        continue;
      }
      const a = time * d.orbitSpeed + d.phase;
      d.group.position.set(
        d.base.x + Math.cos(a) * d.orbitRadius,
        d.hoverHeight + Math.sin(time * 1.7 + d.phase) * 0.25,
        d.base.z + Math.sin(a) * d.orbitRadius,
      );
      d.ring.rotation.z += dt * 2.5;
      if (d.flash > 0) {
        d.flash -= dt;
        const mat = d.body.material as THREE.MeshStandardMaterial;
        mat.emissive.setRGB(Math.max(d.flash * 8, 0), 0.05, 0.05);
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
