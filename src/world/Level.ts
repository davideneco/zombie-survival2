import * as THREE from 'three/webgpu';
import { GameAssets, pbrMaterial } from './assets';
import { boxUV, ensureUV1, mergeModelByMaterial } from './geometry';
import { ColliderGrid } from './ColliderGrid';

interface AddBoxOptions {
  collide?: boolean;
  shootable?: boolean;
  shadow?: boolean;
}

/** Prototype de prop prêt pour l'instanciation (voir propPrototype). */
interface PropPrototype {
  /** Parties rendues (fusionnées par matériau), en espace racine. */
  parts: { geometry: THREE.BufferGeometry; material: THREE.Material | THREE.Material[] }[];
  /** AABB + matrice locale de chaque mesh : même calcul de collider que
   *  l'ancien clonage (Box3.setFromObject), appliqué à la géométrie
   *  simplifiée (écarts d'AABB mesurés ≤ 3 mm). */
  children: { box: THREE.Box3; local: THREE.Matrix4 }[];
  /** Plus grande dimension du prototype à l'échelle 1 (normalisation). */
  maxDim: number;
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
 * Réglages d'ambiance d'une map, interpolés par le cycle jour/nuit
 * (DayNightCycle). Les valeurs « day » décrivent le plein jour historique
 * de la map ; les valeurs « night » la nuit noire. Chaque map surcharge
 * `ambience` avec ses propres constantes.
 */
export interface LevelAmbience {
  /** Exposition du tone mapping : plein jour / nuit noire. */
  exposureDay: number;
  exposureNight: number;
  /** Intensité de l'environnement HDRI (réflexions PBR) : jour / nuit. */
  envDay: number;
  envNight: number;
  /** Intensité du ciel visible (scene.backgroundIntensity) la nuit. */
  backgroundNight: number;
  /** Soleil (directional light) : intensité + couleur jour / nuit (lune). */
  sunDay: { intensity: number; color: THREE.Color };
  sunNight: { intensity: number; color: THREE.Color };
  /** Lumière hémisphérique (ciel/sol) : intensité jour / nuit. */
  hemiDay: number;
  hemiNight: number;
  /** Fog : couleur + distances jour / nuit (visibilité réduite la nuit). */
  fogDay: { color: THREE.Color; near: number; far: number };
  fogNight: { color: THREE.Color; near: number; far: number };
}

/**
 * Niveau jouable : arène industrielle. L'architecture (murs, sol,
 * plateforme, piliers) utilise des boxes avec matériaux PBR scannés ;
 * les props (caisses, fûts, barrières, jerrycans) sont de vrais modèles
 * glTF scannés (Poly Haven CC0), normalisés à l'échelle, **instanciés**
 * (un InstancedMesh par modèle) et dotés de colliders AABB.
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

  /** Soleil et lumière hémisphérique de la map — assignés dans
   *  buildLights() (arène) ou buildMapLights() (Romaniargues), puis
   *  pilotés par le cycle jour/nuit via applyNightFactor(). */
  sun!: THREE.DirectionalLight;
  hemi!: THREE.HemisphereLight;

  /** Ambiance de référence de la map (valeurs de l'arène par défaut,
   *  surchargées par RomaniarguesLevel) — lue par DayNightCycle (Game). */
  readonly ambience: LevelAmbience = {
    exposureDay: 0.95,
    exposureNight: 0.32,
    envDay: 1.0,
    envNight: 0.1,
    backgroundNight: 0.12,
    sunDay: { intensity: 2.3, color: new THREE.Color(0xfff1dd) },
    sunNight: { intensity: 0.12, color: new THREE.Color(0x8fa8ff) },
    hemiDay: 0.35,
    hemiNight: 0.08,
    fogDay: { color: new THREE.Color(0xa9b8c6), near: 55, far: 120 },
    fogNight: { color: new THREE.Color(0x0b1018), near: 18, far: 55 },
  };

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
  /** Prototypes de props préparés pour l'instanciation (cache par clé). */
  private readonly propProtos = new Map<string, PropPrototype | null>();
  /** Matrices monde des props placés, en attente de flushProps(). */
  private readonly propPlacements = new Map<string, THREE.Matrix4[]>();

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
    protected readonly scene: THREE.Scene,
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
   * Prototype de prop pour l'instanciation : géométries fusionnées par
   * matériau (espace racine) + AABB/locales des meshes enfants. Les racines
   * des scans Poly Haven sont à TRS identité (vérifié) : l'espace racine
   * coïncide avec celui dans lequel Box3.setFromObject() mesurait
   * l'ancien clone — même méthode de calcul des colliders, sur la
   * géométrie simplifiée (écarts d'AABB mesurés ≤ 3 mm, grilles de
   * navigation inchangées).
   */
  private propPrototype(key: string): PropPrototype | null {
    const cached = this.propProtos.get(key);
    if (cached !== undefined) return cached;
    const proto = this.assets.models[key];
    if (!proto) {
      this.propProtos.set(key, null);
      return null;
    }
    proto.updateMatrixWorld(true);
    const invRoot = new THREE.Matrix4().copy(proto.matrixWorld).invert();
    const children: { box: THREE.Box3; local: THREE.Matrix4 }[] = [];
    proto.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      children.push({
        box: mesh.geometry.boundingBox!.clone(),
        local: new THREE.Matrix4().multiplyMatrices(invRoot, mesh.matrixWorld),
      });
    });
    // Même mesure que l'ancien placeModel sur le clone frais.
    const box0 = new THREE.Box3().setFromObject(proto);
    const size = box0.getSize(new THREE.Vector3());
    const prototype: PropPrototype = {
      parts: mergeModelByMaterial(proto),
      children,
      maxDim: Math.max(size.x, size.y, size.z) || 1,
    };
    this.propProtos.set(key, prototype);
    return prototype;
  }

  /**
   * Place un prop scanné : normalisé pour que sa plus grande dimension
   * fasse `targetSize` mètres, base posée à `y`, centré en (x, z), avec
   * collider AABB. Les props ne sont plus clonés : les matrices sont
   * empirées puis rendues en InstancedMesh (flushProps) — un draw call
   * par modèle au lieu d'un par mesh cloné. Le calcul de matrices et de
   * colliders est celui de l'ancien clonage (mêmes Box3, mêmes unions),
   * appliqué à la géométrie simplifiée.
   */
  private placeModel(
    key: string,
    x: number,
    z: number,
    targetSize: number,
    y = 0,
    rotY = 0,
  ): void {
    const proto = this.propPrototype(key);
    if (!proto) {
      console.warn(`[Level] Modèle inconnu : ${key}`);
      return;
    }
    const s = targetSize / proto.maxDim;
    const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rotY, 0));
    const scale = new THREE.Vector3(s, s, s);
    const tmp = new THREE.Matrix4();

    // Étape 1 de l'ancien calcul : échelle + rotation, position à
    // l'origine, puis AABB « scaled » qui sert au centrage.
    const rotScale = new THREE.Matrix4().compose(new THREE.Vector3(), quat, scale);
    const scaled = new THREE.Box3();
    for (const child of proto.children) {
      tmp.multiplyMatrices(rotScale, child.local);
      scaled.union(child.box.clone().applyMatrix4(tmp));
    }
    const center = scaled.getCenter(new THREE.Vector3());

    // Étape 2 : position finale, puis collider (union des AABB enfants
    // transformés — le même calcul que Box3.setFromObject sur le clone).
    const matrix = new THREE.Matrix4().compose(
      new THREE.Vector3(x - center.x, y - scaled.min.y, z - center.z),
      quat,
      scale,
    );
    const collider = new THREE.Box3();
    for (const child of proto.children) {
      tmp.multiplyMatrices(matrix, child.local);
      collider.union(child.box.clone().applyMatrix4(tmp));
    }
    this.colliders.push(collider);

    let placements = this.propPlacements.get(key);
    if (!placements) {
      placements = [];
      this.propPlacements.set(key, placements);
    }
    placements.push(matrix);
  }

  /**
   * Construit un InstancedMesh par modèle (et par partie fusionnée) à
   * partir des placements empirés par placeModel. Appelé en fin de
   * construction de l'arène. Les InstancedMesh sont shootables : le
   * raycast des tirs les teste nativement (via instanceId).
   */
  private flushProps(): void {
    for (const [key, matrices] of this.propPlacements) {
      const proto = this.propPrototype(key);
      if (!proto) continue;
      for (const part of proto.parts) {
        const mesh = new THREE.InstancedMesh(part.geometry, part.material, matrices.length);
        matrices.forEach((matrix, i) => mesh.setMatrixAt(i, matrix));
        mesh.instanceMatrix.needsUpdate = true;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.name = `prop-${key}`;
        // Frustum culling sur l'ensemble des instances (et raycast).
        mesh.computeBoundingSphere();
        this.group.add(mesh);
        this.shootables.push(mesh);
      }
    }
    this.propPlacements.clear();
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

    // Props empirés pendant le build → un InstancedMesh par modèle.
    this.flushProps();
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
    this.sun = sun;
    // Lumière hémisphérique (ciel/sol) : même rig que Romaniargues pour
    // que le cycle jour/nuit pilote un éclairage cohérent sur les deux maps.
    this.hemi = new THREE.HemisphereLight(0xbfd4ff, 0x35402d, this.ambience.hemiDay);
    scene.add(this.hemi);
  }

  /**
   * Applique le facteur nuit (0 = plein jour, 1 = nuit noire) au rig
   * d'éclairage de la map : soleil/lune, hémisphère et fog. L'exposition
   * et l'environnement HDRI sont pilotés par DayNightCycle (Game), qui
   * possède le renderer et la scène. Aucune nouvelle lumière n'est crée :
   * le directional light existant sert de soleil le jour et de lune la nuit.
   */
  applyNightFactor(f: number): void {
    const amb = this.ambience;
    this.sun.intensity = THREE.MathUtils.lerp(amb.sunDay.intensity, amb.sunNight.intensity, f);
    this.sun.color.copy(amb.sunDay.color).lerp(amb.sunNight.color, f);
    this.hemi.intensity = THREE.MathUtils.lerp(amb.hemiDay, amb.hemiNight, f);
    const fog = this.scene.fog;
    if (fog instanceof THREE.Fog) {
      fog.color.copy(amb.fogDay.color).lerp(amb.fogNight.color, f);
      fog.near = THREE.MathUtils.lerp(amb.fogDay.near, amb.fogNight.near, f);
      fog.far = THREE.MathUtils.lerp(amb.fogDay.far, amb.fogNight.far, f);
    }
  }
}
