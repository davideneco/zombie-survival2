import * as THREE from 'three';
import { concreteAlbedo, metalAlbedo, noiseRoughness, woodAlbedo } from './textures';

interface AddBoxOptions {
  collide?: boolean;
  shootable?: boolean;
  shadow?: boolean;
}

/**
 * Niveau jouable : arène fermée avec matériaux PBR procéduraux,
 * soleil avec ombres douces et lumière ambiante hémisphérique.
 * Expose les colliders (Box3) pour le joueur et les meshes "shootables"
 * pour le raycast des tirs.
 */
export class Level {
  readonly group = new THREE.Group();
  readonly colliders: THREE.Box3[] = [];
  readonly shootables: THREE.Object3D[] = [];

  private readonly concreteMat: THREE.MeshStandardMaterial;
  private readonly woodMat: THREE.MeshStandardMaterial;
  private readonly metalMat: THREE.MeshStandardMaterial;

  constructor(scene: THREE.Scene) {
    const rough = noiseRoughness();
    rough.repeat.set(8, 8);

    const concreteMap = concreteAlbedo();
    concreteMap.repeat.set(6, 6);
    this.concreteMat = new THREE.MeshStandardMaterial({
      map: concreteMap,
      roughnessMap: rough,
      bumpMap: rough,
      bumpScale: 0.015,
      roughness: 0.95,
      metalness: 0.02,
      color: 0xcfcfd4,
    });

    this.woodMat = new THREE.MeshStandardMaterial({
      map: woodAlbedo(),
      roughness: 0.8,
      metalness: 0.0,
      bumpMap: rough,
      bumpScale: 0.01,
    });

    const metalMap = metalAlbedo();
    metalMap.repeat.set(2, 2);
    this.metalMat = new THREE.MeshStandardMaterial({
      map: metalMap,
      roughness: 0.4,
      metalness: 0.85,
    });

    this.buildGround();
    this.buildWalls();
    this.buildProps();
    this.buildLights(scene);
    scene.add(this.group);
  }

  private addBox(
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    mat: THREE.Material,
    opts: AddBoxOptions = {},
  ): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.set(x, y + h / 2, z);
    mesh.castShadow = opts.shadow ?? true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    if (opts.collide !== false) {
      this.colliders.push(new THREE.Box3().setFromObject(mesh));
    }
    if (opts.shootable !== false) this.shootables.push(mesh);
    return mesh;
  }

  private buildGround(): void {
    const map = concreteAlbedo();
    map.repeat.set(24, 24);
    const rough = noiseRoughness();
    rough.repeat.set(24, 24);
    const mat = new THREE.MeshStandardMaterial({
      map,
      roughnessMap: rough,
      bumpMap: rough,
      bumpScale: 0.02,
      roughness: 0.96,
      metalness: 0.03,
      color: 0xb9bcc0,
    });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), mat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.group.add(ground);
    this.shootables.push(ground);
  }

  private buildWalls(): void {
    const H = 6;
    const T = 0.6;
    const S = 40;
    this.addBox(S, H, T, 0, 0, -S / 2, this.concreteMat);
    this.addBox(S, H, T, 0, 0, S / 2, this.concreteMat);
    this.addBox(T, H, S, -S / 2, 0, 0, this.concreteMat);
    this.addBox(T, H, S, S / 2, 0, 0, this.concreteMat);
  }

  private buildProps(): void {
    // Caisses en bois (couverture), certaines empilées
    const crate = (x: number, z: number, s: number, y = 0): void => {
      this.addBox(s, s, s, x, y, z, this.woodMat);
    };
    crate(-6, -2, 1.6);
    crate(-6, -3.7, 1.6);
    crate(-4.3, -2, 1.6);
    crate(-6, -2, 1.2, 1.6);
    crate(6, 2, 1.8);
    crate(7.9, 2, 1.8);
    crate(6, 3.9, 1.8);
    crate(6, 2, 1.4, 1.8);
    crate(-10, 8, 1.5);
    crate(11, -9, 1.5);
    crate(12.4, -9, 1.5);

    // Plateforme centrale surélevée (franchissable en sautant)
    this.addBox(5, 0.6, 5, 0, 0, -6, this.concreteMat);
    crate(0, -6, 1.4, 0.6);
    crate(1.6, -6, 1.4, 0.6);

    // Piliers
    for (const [px, pz] of [[-10, -10], [10, -10], [-10, 10], [10, 10]] as [number, number][]) {
      this.addBox(1, 5, 1, px, 0, pz, this.concreteMat);
    }

    // Fûts métalliques
    const barrel = (x: number, z: number): void => {
      const mesh = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 1, 20), this.metalMat);
      mesh.position.set(x, 0.5, z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.group.add(mesh);
      this.shootables.push(mesh);
      this.colliders.push(
        new THREE.Box3(
          new THREE.Vector3(x - 0.35, 0, z - 0.35),
          new THREE.Vector3(x + 0.35, 1, z + 0.35),
        ),
      );
    };
    barrel(-9, 5);
    barrel(-8.2, 5.6);
    barrel(9, -5);
    barrel(12, 8);
    barrel(-12, -8);
    barrel(3, 9);
  }

  private buildLights(scene: THREE.Scene): void {
    const sun = new THREE.DirectionalLight(0xfff1dd, 3.2);
    sun.position.set(18, 26, 12);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -26;
    sun.shadow.camera.right = 26;
    sun.shadow.camera.top = 26;
    sun.shadow.camera.bottom = -26;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 70;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.03;
    scene.add(sun);

    const hemi = new THREE.HemisphereLight(0xbcd3ff, 0x53504a, 0.55);
    scene.add(hemi);
  }
}
