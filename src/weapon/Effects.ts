import * as THREE from 'three/webgpu';
import { sparkTexture } from '../world/textures';

interface Particle {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  life: number;
  maxLife: number;
  r: number;
  g: number;
  b: number;
}

const ZERO_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);

/**
 * Effets visuels poolés (aucune allocation en cours de partie) :
 * traceurs de balles, étincelles d'impact, décals de trous,
 * explosions de drones (particules + onde de choc).
 *
 * Note WebGPU : le WebGPURenderer rend les primitives Points en 1 pixel
 * quel que soit le backend — les particules utilisent donc un
 * InstancedMesh de quads billboardés face à la caméra.
 */
export class Effects {
  readonly group = new THREE.Group();

  private readonly tracers: { line: THREE.Line; life: number }[] = [];
  private tracerIndex = 0;

  private readonly MAX_PARTICLES = 400;
  private readonly particles: Particle[] = [];
  private readonly particleMesh: THREE.InstancedMesh;
  private readonly dummy = new THREE.Object3D();
  private readonly tmpColor = new THREE.Color();

  private readonly decals: { mesh: THREE.Mesh; life: number }[] = [];
  private decalIndex = 0;

  private readonly rings: { mesh: THREE.Mesh; life: number }[] = [];

  constructor(
    scene: THREE.Scene,
    private readonly camera: THREE.Camera,
  ) {
    // --- Pool de traceurs ---
    for (let i = 0; i < 16; i++) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(4), 2));
      const mat = new THREE.LineBasicMaterial({
        color: 0xffe9a8,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const line = new THREE.Line(geo, mat);
      line.frustumCulled = false;
      this.group.add(line);
      this.tracers.push({ line, life: 0 });
    }

    // --- Pool de particules : quads instanciés billboardés ---
    for (let i = 0; i < this.MAX_PARTICLES; i++) {
      this.particles.push({
        pos: new THREE.Vector3(0, -999, 0),
        vel: new THREE.Vector3(),
        life: 0,
        maxLife: 1,
        r: 1,
        g: 1,
        b: 1,
      });
    }

    const particleGeo = new THREE.PlaneGeometry(1, 1);
    const particleMat = new THREE.MeshBasicMaterial({
      map: sparkTexture(),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.particleMesh = new THREE.InstancedMesh(
      particleGeo,
      particleMat,
      this.MAX_PARTICLES,
    );
    this.particleMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.particleMesh.frustumCulled = false;
    for (let i = 0; i < this.MAX_PARTICLES; i++) {
      this.particleMesh.setMatrixAt(i, ZERO_MATRIX);
      this.particleMesh.setColorAt(i, this.tmpColor.setRGB(0, 0, 0));
    }
    this.group.add(this.particleMesh);

    // --- Pool de décals ---
    const decalGeo = new THREE.CircleGeometry(0.04, 10);
    for (let i = 0; i < 24; i++) {
      const decalMat = new THREE.MeshStandardMaterial({
        color: 0x141414,
        roughness: 1,
        metalness: 0,
        transparent: true,
        opacity: 0,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(decalGeo, decalMat);
      mesh.visible = false;
      this.group.add(mesh);
      this.decals.push({ mesh, life: 0 });
    }

    scene.add(this.group);
  }

  tracer(from: THREE.Vector3, to: THREE.Vector3): void {
    const t = this.tracers[this.tracerIndex];
    this.tracerIndex = (this.tracerIndex + 1) % this.tracers.length;
    const attr = t.line.geometry.getAttribute('position') as THREE.BufferAttribute;
    attr.setXYZ(0, from.x, from.y, from.z);
    attr.setXYZ(1, to.x, to.y, to.z);
    attr.needsUpdate = true;
    t.life = 0.07;
    (t.line.material as THREE.LineBasicMaterial).opacity = 0.9;
  }

  impact(point: THREE.Vector3, normal: THREE.Vector3): void {
    for (let i = 0; i < 10; i++) {
      this.spawnParticle(point, normal, 3.5, 0.35, 1.0, 0.75, 0.35);
    }
    const d = this.decals[this.decalIndex];
    this.decalIndex = (this.decalIndex + 1) % this.decals.length;
    d.mesh.position.copy(point).addScaledVector(normal, 0.003);
    d.mesh.lookAt(point.clone().add(normal));
    d.mesh.visible = true;
    d.life = 8;
    (d.mesh.material as THREE.MeshStandardMaterial).opacity = 0.85;
  }

  /** Gerbe de terre : spawn de zombie qui sort du sol. */
  dirtBurst(point: THREE.Vector3): void {
    for (let i = 0; i < 26; i++) {
      this.spawnParticle(point, new THREE.Vector3(0, 1, 0), 3.2, 0.9, 0.36, 0.27, 0.18);
    }
  }

  explosion(point: THREE.Vector3): void {    for (let i = 0; i < 36; i++) {
      this.spawnParticle(point, new THREE.Vector3(0, 1, 0), 7, 0.7, 1.0, 0.55, 0.2);
    }
    const geo = new THREE.RingGeometry(0.1, 0.14, 32);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffaa44,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.copy(point);
    mesh.lookAt(point.clone().add(new THREE.Vector3(0, 1, 0.0001)));
    this.group.add(mesh);
    this.rings.push({ mesh, life: 0.45 });
  }

  private spawnParticle(
    origin: THREE.Vector3,
    normal: THREE.Vector3,
    speed: number,
    life: number,
    r: number,
    g: number,
    b: number,
  ): void {
    let p: Particle | undefined;
    for (const candidate of this.particles) {
      if (candidate.life <= 0) {
        p = candidate;
        break;
      }
    }
    if (!p) return;
    p.pos.copy(origin);
    p.vel
      .set(
        normal.x + (Math.random() - 0.5) * 1.6,
        normal.y + (Math.random() - 0.5) * 1.6 + 0.4,
        normal.z + (Math.random() - 0.5) * 1.6,
      )
      .normalize()
      .multiplyScalar(speed * (0.4 + Math.random() * 0.8));
    p.life = p.maxLife = life * (0.6 + Math.random() * 0.8);
    p.r = r;
    p.g = g;
    p.b = b;
  }

  update(dt: number): void {
    // Traceurs
    for (const t of this.tracers) {
      if (t.life > 0) {
        t.life -= dt;
        (t.line.material as THREE.LineBasicMaterial).opacity = Math.max(t.life / 0.07, 0) * 0.9;
      }
    }

    // Particules (quads billboardés face caméra)
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (p.life > 0) {
        p.life -= dt;
        p.vel.y -= 9.8 * dt;
        p.pos.addScaledVector(p.vel, dt);

        const k = Math.max(p.life / p.maxLife, 0);
        const size = 0.07 * (0.4 + k * 0.6);

        this.dummy.position.copy(p.pos);
        this.dummy.quaternion.copy(this.camera.quaternion);
        this.dummy.scale.set(size, size, size);
        this.dummy.updateMatrix();
        this.particleMesh.setMatrixAt(i, this.dummy.matrix);
        this.particleMesh.setColorAt(i, this.tmpColor.setRGB(p.r * k, p.g * k, p.b * k));
      } else {
        this.particleMesh.setMatrixAt(i, ZERO_MATRIX);
      }
    }
    this.particleMesh.instanceMatrix.needsUpdate = true;
    if (this.particleMesh.instanceColor) this.particleMesh.instanceColor.needsUpdate = true;

    // Décals
    for (const d of this.decals) {
      if (d.life > 0) {
        d.life -= dt;
        const mat = d.mesh.material as THREE.MeshStandardMaterial;
        if (d.life < 1) mat.opacity = Math.max(d.life, 0) * 0.85;
        if (d.life <= 0) d.mesh.visible = false;
      }
    }

    // Ondes de choc
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.life -= dt;
      const k = 1 - r.life / 0.45;
      r.mesh.scale.setScalar(1 + k * 14);
      (r.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(1 - k, 0) * 0.9;
      if (r.life <= 0) {
        this.group.remove(r.mesh);
        r.mesh.geometry.dispose();
        (r.mesh.material as THREE.Material).dispose();
        this.rings.splice(i, 1);
      }
    }
  }
}
