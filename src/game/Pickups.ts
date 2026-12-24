import * as THREE from 'three/webgpu';
import { GameAssets } from '../world/assets';
import { Player } from '../player/Player';
import { Level, LevelPoint } from '../world/Level';

export type PickupType = 'ammo' | 'health';

interface Pickup {
  type: PickupType;
  group: THREE.Group;
  mats: THREE.MeshStandardMaterial[];
  active: boolean;
  respawnTimer: number;
  baseY: number;
  phase: number;
  home: THREE.Vector3;
  /** Couleur du pulse emissif. */
  emissive: number;
}

export interface PickupCallbacks {
  onAmmo: (amount: number) => void;
  onHealth: (amount: number) => void;
}

/** Points de spawn des pickups dans l'arène (loin des props). */
const SPAWN_POINTS: [number, number][] = [
  [-14, 14],
  [14, 14],
  [-14, -14],
  [14, -14],
  [0, 16],
  [-16, 0],
  [16, 0],
  [0, -16],
  [-8, 10],
  [8, -10],
];

const AMMO_AMOUNT = 60;
const HEALTH_AMOUNT = 40;
const RESPAWN_DELAY = 12;
const COLLECT_RADIUS = 1.3;

/**
 * Pickups à ramasser (économie de survival, phase 2) : caisses de
 * munitions (+60 reserve) et medkits (+40 PV). Modèles scannés CC0
 * réutilisés, rotation + flottement + pulse emissif pour la lisibilité.
 * Respawn différé après ramassage.
 */
export class Pickups {
  readonly group = new THREE.Group();
  private readonly items: Pickup[] = [];
  private readonly spawnPoints: LevelPoint[];

  constructor(
    scene: THREE.Scene,
    assets: GameAssets,
    private readonly callbacks: PickupCallbacks,
    private readonly level?: Level,
  ) {
    const customPoints = level?.pickupPoints ?? [];
    this.spawnPoints = customPoints.length > 0
      ? customPoints.map((p) => ({ ...p }))
      : SPAWN_POINTS.map(([x, z]) => ({ x, y: 0, z }));
    const ammoProto = assets.models['ammo_box'];
    const healthProto = assets.models['plastic_crate_01'];

    const make = (type: PickupType, proto: THREE.Group | undefined, targetSize: number, emissive: number): Pickup | null => {
      if (!proto) return null;
      const model = proto.clone(true);
      const mats: THREE.MeshStandardMaterial[] = [];
      model.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.castShadow = true;
        mesh.material = (mesh.material as THREE.Material).clone();
        mats.push(mesh.material as THREE.MeshStandardMaterial);
      });
      // Normalisation : plus grande dimension → targetSize, posé au sol
      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3());
      model.scale.setScalar(targetSize / (Math.max(size.x, size.y, size.z) || 1));
      model.updateMatrixWorld(true);
      const scaled = new THREE.Box3().setFromObject(model);
      const center = scaled.getCenter(new THREE.Vector3());
      model.position.set(-center.x, -scaled.min.y, -center.z);

      const group = new THREE.Group();
      group.add(model);
      this.group.add(group);
      return {
        type,
        group,
        mats,
        active: false,
        respawnTimer: 0,
        baseY: 0,
        phase: Math.random() * Math.PI * 2,
        home: new THREE.Vector3(),
        emissive,
      };
    };

    // 3 munitions + 1 soin actifs au départ
    const defs: { type: PickupType; proto: THREE.Group | undefined; size: number; emissive: number }[] = [
      { type: 'ammo', proto: ammoProto, size: 0.45, emissive: 0xffaa22 },
      { type: 'ammo', proto: ammoProto, size: 0.45, emissive: 0xffaa22 },
      { type: 'ammo', proto: ammoProto, size: 0.45, emissive: 0xffaa22 },
      { type: 'health', proto: healthProto, size: 0.4, emissive: 0x22ff66 },
    ];
    for (const d of defs) {
      const p = make(d.type, d.proto, d.size, d.emissive);
      if (p) this.items.push(p);
    }
    scene.add(this.group);
    this.reset();
  }

  reset(): void {
    const used = new Set<number>();
    for (const p of this.items) {
      let idx = Math.floor(Math.random() * this.spawnPoints.length);
      let guard = 0;
      while (used.has(idx) && guard++ < 20) idx = Math.floor(Math.random() * this.spawnPoints.length);
      used.add(idx);
      const point = this.spawnPoints[idx];
      this.place(p, point.x, point.z, point.y);
      p.active = true;
      p.group.visible = true;
      p.respawnTimer = 0;
    }
  }

  private place(p: Pickup, x: number, z: number, y = 0): void {
    const groundY = this.level?.getGroundHeight(x, z) ?? y;
    p.home.set(x, groundY, z);
    p.group.position.set(x, groundY, z);
    p.baseY = groundY;
  }

  update(dt: number, time: number, player: Player): void {
    for (const p of this.items) {
      if (!p.active) {
        p.respawnTimer -= dt;
        if (p.respawnTimer <= 0) {
          // Respawn sur un point libre tiroir au hasard
          const pt = this.spawnPoints[Math.floor(Math.random() * this.spawnPoints.length)];
          this.place(p, pt.x, pt.z, pt.y);
          p.active = true;
          p.group.visible = true;
        }
        continue;
      }

      // Animation : rotation lente + flottement + pulse emissif
      p.group.rotation.y += dt * 1.2;
      p.group.position.y = p.baseY + 0.15 + Math.sin(time * 2 + p.phase) * 0.08;
      const pulse = 0.35 + 0.25 * Math.sin(time * 4 + p.phase);
      for (const m of p.mats) m.emissive.setHex(p.emissive).multiplyScalar(pulse);

      // Ramassage à proximité du joueur
      const dx = player.position.x - p.group.position.x;
      const dz = player.position.z - p.group.position.z;
      const dy = player.position.y - p.group.position.y;
      if (dx * dx + dz * dz < COLLECT_RADIUS * COLLECT_RADIUS && Math.abs(dy) <= 1.8 && player.alive) {
        p.active = false;
        p.group.visible = false;
        p.respawnTimer = RESPAWN_DELAY;
        if (p.type === 'ammo') this.callbacks.onAmmo(AMMO_AMOUNT);
        else this.callbacks.onHealth(HEALTH_AMOUNT);
      }
    }
  }

  /** État de debug (tests headless). */
  getDebugState(): Record<string, unknown> {
    return {
      items: this.items.map((p) => ({
        type: p.type,
        active: p.active,
        x: +p.group.position.x.toFixed(2),
        y: +p.group.position.y.toFixed(2),
        baseY: +p.baseY.toFixed(2),
        groundY: +(this.level?.getGroundHeight(p.group.position.x, p.group.position.z) ?? p.baseY).toFixed(2),
        z: +p.group.position.z.toFixed(2),
      })),
    };
  }
}
