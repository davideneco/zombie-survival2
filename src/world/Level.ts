import * as THREE from 'three/webgpu';
import { GameAssets, pbrMaterial } from './assets';
import { boxUV, ensureUV1 } from './geometry';
import { ColliderGrid } from './ColliderGrid';

interface AddBoxOptions {
  collide?: boolean;
  shootable?: boolean;
  shadow?: boolean;
}

export interface LevelPoint {
  x: number;
  y: number;
  z: number;
}

export interface LevelBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/**
 * Niveau jouable : arène industrielle. L'architecture (murs, sol,
 * plateforme, piliers) utilise des boxes avec matériaux PBR scannés ;
 * les props (caisses, fûts, barrières, jerrycans) sont de vrais modèles
 * glTF scannés (Poly Haven CC0), clonés, normalisés à l'échelle et
 * dotés de colliders AABB.
 *
 * Éclairé par un HDRI réel (scene.environment) + un soleil à ombres
 * douces. Expose les colliders (Box3) pour le joueur et les meshes
 * "shootables" pour le raycast des tirs.
 */
export class Level {
  readonly group = new THREE.Group();
  readonly colliders: THREE.Box3[] = [];
  readonly shootables: THREE.Object3D[] = [];
  private colliderGridCache: ColliderGrid | null = null;

  /**
   * Broadphase spatiale des colliders (grille de cellules XZ, phase 4 perf).
   * Construite à la première utilisation — le niveau est alors entièrement
   * construit et ses colliders statiques — puis mise en cache. Ne pas
   * ajouter de collider après le premier accès : la grille ne serait plus
   * à jour (level.colliders reste la source de vérité).
   */
  get colliderGrid(): ColliderGrid {
    if (!this.colliderGridCache) {
      this.colliderGridCache = new ColliderGrid(this.colliders);
    }
    return this.colliderGridCache;
  }

  private readonly floorMat: THREE.MeshStandardMaterial;
  private readonly wallMat: THREE.MeshStandardMaterial;

  /** Identifiant stable utilisé par le sélecteur de map et les tests. */
  get mapId(): string {
    return 'arena';
  }

  get displayName(): string {
    return 'Arène';
  }

  /** Les valeurs par défaut décrivent l’arène historique, à y = 0. */
  get playerStart(): LevelPoint {
    return { x: 0, y: 0, z: 12 };
  }

  get playerYaw(): number {
    return 0;
  }

  get spawnPoints(): readonly LevelPoint[] {
    return [];
  }

  get pickupPoints(): readonly LevelPoint[] {
    return [];
  }

  get targetCenter(): LevelPoint {
    return { x: 0, y: 0, z: -2 };
  }

  get targetRadius(): number {
    return 15;
  }

  /** Null conserve l’ancien spawn aléatoire borné à [-17, 17]. */
  get bounds(): LevelBounds | null {
    return null;
  }

  getGroundHeight(_x: number, _z: number): number {
    return 0;
  }

  /** Active les garde-fous de pente uniquement pour les maps avec MNT. */
  get hasTerrain(): boolean {
    return false;
  }

  /** Indique si un zombie peut apparaître à cette position. */
  isSpawnable(_x: number, _z: number): boolean {
    return true;
  }

  constructor(
    scene: THREE.Scene,
    private readonly assets: GameAssets,
    buildArena = true,
  ) {
    this.floorMat = pbrMaterial(assets.floor, { normalScale: 1.0, aoIntensity: 0.9 });
    this.wallMat = pbrMaterial(assets.wall, { normalScale: 1.0, aoIntensity: 0.8 });

    // Une map dérivée peut réutiliser l’interface sans construire l’arène.
    if (buildArena) {
      this.buildGround();
      this.buildWalls();
      this.buildProps();
      this.buildLights(scene);
    }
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

  /**
   * Place un clone d'un modèle scanné : normalisé pour que sa plus grande
   * dimension fasse `targetSize` mètres, base posée à `y`, centré en
   * (x, z), avec collider AABB et meshes shootables.
   */
  private placeModel(
    key: string,
    x: number,
    z: number,
    targetSize: number,
    y = 0,
    rotY = 0,
  ): void {
    const proto = this.assets.models[key];
    if (!proto) {
      console.warn(`[Level] Modèle inconnu : ${key}`);
      return;
    }

    const model = proto.clone(true);

    // Normalisation d'échelle sur la plus grande dimension
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    model.scale.setScalar(targetSize / maxDim);
    model.rotation.y = rotY;
    model.updateMatrixWorld(true);

    // Centrage en (x, z) et pose de la base à y
    const scaled = new THREE.Box3().setFromObject(model);
    const center = scaled.getCenter(new THREE.Vector3());
    model.position.set(x - center.x, y - scaled.min.y, z - center.z);
    model.updateMatrixWorld(true);

    model.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) this.shootables.push(obj);
    });

    this.group.add(model);
    this.colliders.push(new THREE.Box3().setFromObject(model));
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
    // --- Cover en caisses (modèles scannés) ---
    this.placeModel('wooden_crate_01', -6, -2, 1.3, 0, 0.3);
    this.placeModel('wooden_crate_01', -6, -3.6, 1.3, 0, -0.2);
    this.placeModel('old_military_crate', -4.2, -2, 1.5, 0, 0.15);
    this.placeModel('ammo_box', -6, -2, 0.6, 1.15, 0.5);

    this.placeModel('old_military_crate', 6, 2, 1.6, 0, -0.4);
    this.placeModel('wooden_crate_01', 7.8, 2, 1.3, 0, 0.25);
    this.placeModel('plastic_crate_01', 6, 3.8, 1.1, 0, 0.1);
    this.placeModel('ammo_box', 6, 2, 0.6, 1.45, 0.9);

    this.placeModel('wooden_crate_01', -10, 8, 1.4, 0, 0.6);
    this.placeModel('old_military_crate', 11, -9, 1.5, 0, 0.2);
    this.placeModel('plastic_crate_01', 12.3, -9, 1.1, 0, -0.3);

    // --- Fûts et jerrycans ---
    this.placeModel('Barrel_01', -9, 5, 1.1, 0, 0);
    this.placeModel('Barrel_01', -8.1, 5.7, 1.1, 0, 1.2);
    this.placeModel('Barrel_01', 9, -5, 1.1, 0, 2.1);
    this.placeModel('Barrel_01', 12, 8, 1.1, 0, 0.7);
    this.placeModel('Barrel_01', -12, -8, 1.1, 0, 1.9);
    this.placeModel('metal_jerrycan', 3, 9, 0.55, 0, 0.4);
    this.placeModel('metal_jerrycan', -3.5, 6, 0.55, 0, 2.4);

    // --- Barrières béton (cover bas) ---
    this.placeModel('concrete_road_barrier', 0, 4, 2.2, 0, 0);
    this.placeModel('concrete_road_barrier', -3, -8, 2.2, 0, Math.PI / 2);
    this.placeModel('concrete_road_barrier', 8, -2, 2.2, 0, Math.PI / 2);

    // --- Plateforme centrale surélevée (franchissable en sautant) ---
    this.addBox(5, 0.6, 5, 0, 0, -6, this.wallMat);
    this.placeModel('old_military_crate', 0, -6, 1.4, 0.6, 0.3);
    this.placeModel('wooden_crate_01', 1.7, -6, 1.2, 0.6, -0.2);

    // --- Piliers ---
    for (const [px, pz] of [
      [-10, -10],
      [10, -10],
      [-10, 10],
      [10, 10],
    ] as [number, number][]) {
      this.addBox(1, 5, 1, px, 0, pz, this.wallMat);
    }
  }

  private buildLights(scene: THREE.Scene): void {
    // Soleil : ombres portées. L'ambiance/réflexions viennent du HDRI.
    const sun = new THREE.DirectionalLight(0xfff1dd, 2.3);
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
