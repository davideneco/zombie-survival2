import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { GameAssets, pbrMaterial } from './assets';
import { boxUV, ensureUV1 } from './geometry';

interface AddBoxOptions {
  collide?: boolean;
  shootable?: boolean;
  shadow?: boolean;
}

/**
 * Niveau jouable : arène industrielle avec matériaux PBR scannés
 * (Poly Haven CC0), éclairée par un HDRI réel (fourni via
 * scene.environment) + un soleil à ombres douces.
 * Expose les colliders (Box3) pour le joueur et les meshes "shootables"
 * pour le raycast des tirs.
 */
export class Level {
  readonly group = new THREE.Group();
  readonly colliders: THREE.Box3[] = [];
  readonly shootables: THREE.Object3D[] = [];

  private readonly floorMat: THREE.MeshStandardMaterial;
  private readonly wallMat: THREE.MeshStandardMaterial;
  private readonly woodMat: THREE.MeshStandardMaterial;
  private readonly metalMat: THREE.MeshStandardMaterial;

  constructor(scene: THREE.Scene, assets: GameAssets) {
    this.floorMat = pbrMaterial(assets.floor, { normalScale: 1.0, aoIntensity: 0.9 });
    this.wallMat = pbrMaterial(assets.wall, { normalScale: 1.0, aoIntensity: 0.8 });
    this.woodMat = pbrMaterial(assets.wood, { normalScale: 1.1, aoIntensity: 0.8 });
    this.metalMat = pbrMaterial(assets.rustyMetal, {
      normalScale: 1.0,
      aoIntensity: 0.7,
      envMapIntensity: 1.1,
    });

    this.buildGround();
    this.buildWalls();
    this.buildProps();
    this.buildLights(scene);
    scene.add(this.group);
  }

  /** Box avec UV remises à l'échelle pour une densité de texels uniforme. */
  private addBox(
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    mat: THREE.Material,
    opts: AddBoxOptions = {},
    tile = 2,
  ): THREE.Mesh {
    const geo = new THREE.BoxGeometry(w, h, d);
    boxUV(geo, w, h, d, tile);
    ensureUV1(geo);
    const mesh = new THREE.Mesh(geo, mat);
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

  /** Caisse en bois aux arêtes biseautées (accroche la lumière, moins "cubique"). */
  private addCrate(x: number, z: number, s: number, y = 0): void {
    const geo = new RoundedBoxGeometry(s, s, s, 2, 0.05);
    ensureUV1(geo);
    const mesh = new THREE.Mesh(geo, this.woodMat);
    mesh.position.set(x, y + s / 2, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.colliders.push(new THREE.Box3().setFromObject(mesh));
    this.shootables.push(mesh);
  }

  private buildGround(): void {
    const geo = new THREE.PlaneGeometry(80, 80);
    ensureUV1(geo);
    const ground = new THREE.Mesh(geo, this.floorMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.group.add(ground);
    this.shootables.push(ground);
  }

  private buildWalls(): void {
    const H = 6;
    const T = 0.6;
    const S = 40;
    this.addBox(S, H, T, 0, 0, -S / 2, this.wallMat);
    this.addBox(S, H, T, 0, 0, S / 2, this.wallMat);
    this.addBox(T, H, S, -S / 2, 0, 0, this.wallMat);
    this.addBox(T, H, S, S / 2, 0, 0, this.wallMat);
  }

  private buildProps(): void {
    // Caisses en bois (couverture), certaines empilées
    const crate = (x: number, z: number, s: number, y = 0): void => this.addCrate(x, z, s, y);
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
    this.addBox(5, 0.6, 5, 0, 0, -6, this.wallMat);
    crate(0, -6, 1.4, 0.6);
    crate(1.6, -6, 1.4, 0.6);

    // Piliers
    for (const [px, pz] of [
      [-10, -10],
      [10, -10],
      [-10, 10],
      [10, 10],
    ] as [number, number][]) {
      this.addBox(1, 5, 1, px, 0, pz, this.wallMat);
    }

    // Fûts métalliques rouillés
    const barrel = (x: number, z: number): void => {
      const geo = new THREE.CylinderGeometry(0.35, 0.35, 1, 24);
      ensureUV1(geo);
      const mesh = new THREE.Mesh(geo, this.metalMat);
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
    // Soleil : ombres portées. L'ambiance/réflexions viennent du HDRI.
    const sun = new THREE.DirectionalLight(0xfff1dd, 2.6);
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
  }
}
