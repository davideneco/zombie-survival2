import * as THREE from 'three/webgpu';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/** Set de maps PBR scannées (Poly Haven CC0) : albédo, normal GL, ARM. */
export interface PBRSet {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  armMap: THREE.Texture;
}

export interface GameAssets {
  floor: PBRSet;
  wall: PBRSet;
  gunMetal: PBRSet;
  hdri: THREE.Texture;
  /** Prototypes de modèles glTF (clonés par le niveau). */
  models: Record<string, THREE.Group>;
}

interface TextureDef {
  key: 'floor' | 'wall' | 'gunMetal';
  id: string;
  repeat: [number, number];
}

/**
 * Textures du jeu. Les repeats sont réglés par matériau :
 * - floor : tuile de 2 m sur un plan de 80 m → repeat 40
 * - wall  : repeat 1, la densité est gérée par boxUV() sur la géométrie
 * - gunMetal : viewmodel, petites surfaces → repeat 3
 */
const TEXTURE_DEFS: TextureDef[] = [
  { key: 'floor', id: 'concrete_floor_worn_001', repeat: [40, 40] },
  { key: 'wall', id: 'concrete_wall_005', repeat: [1, 1] },
  { key: 'gunMetal', id: 'metal_plate_02', repeat: [3, 3] },
];

/** Modèles glTF scannés (Poly Haven CC0, 1K). */
const MODEL_IDS = [
  'wooden_crate_01',
  'old_military_crate',
  'Barrel_01',
  'ammo_box',
  'concrete_road_barrier',
  'metal_jerrycan',
  'plastic_crate_01',
];

const HDRI_URL = '/assets/hdri/kloofendal_48d_partly_cloudy_puresky_1k.hdr';
const MAX_ANISOTROPY = 8;

/**
 * Charge tous les assets du jeu (textures PBR, HDRI, modèles glTF) avec
 * une progression. À appeler avant de construire la Game.
 */
export async function loadAssets(onProgress?: (ratio: number) => void): Promise<GameAssets> {
  const manager = new THREE.LoadingManager();
  manager.onProgress = (_url: string, loaded: number, total: number) => {
    onProgress?.(total > 0 ? loaded / total : 0);
  };

  const texLoader = new THREE.TextureLoader(manager);
  const hdrLoader = new HDRLoader(manager);
  const gltfLoader = new GLTFLoader(manager);

  const loadTexture = (
    url: string,
    srgb: boolean,
    repeat: [number, number],
  ): Promise<THREE.Texture> =>
    new Promise((resolve, reject) => {
      texLoader.load(
        url,
        (tex) => {
          tex.wrapS = THREE.RepeatWrapping;
          tex.wrapT = THREE.RepeatWrapping;
          tex.repeat.set(repeat[0], repeat[1]);
          tex.anisotropy = MAX_ANISOTROPY;
          if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
          resolve(tex);
        },
        undefined,
        () => reject(new Error(`Échec de chargement : ${url}`)),
      );
    });

  const sets: Partial<Record<TextureDef['key'], PBRSet>> = {};
  const models: Record<string, THREE.Group> = {};

  const textureJobs = TEXTURE_DEFS.map(async (def) => {
    const dir = `/assets/textures/${def.id}`;
    const [map, normalMap, armMap] = await Promise.all([
      loadTexture(`${dir}/diff.jpg`, true, def.repeat),
      loadTexture(`${dir}/nor_gl.jpg`, false, def.repeat),
      loadTexture(`${dir}/arm.jpg`, false, def.repeat),
    ]);
    sets[def.key] = { map, normalMap, armMap };
  });

  const hdriPromise = new Promise<THREE.Texture>((resolve, reject) => {
    hdrLoader.load(
      HDRI_URL,
      (tex) => {
        tex.mapping = THREE.EquirectangularReflectionMapping;
        resolve(tex);
      },
      undefined,
      () => reject(new Error(`Échec de chargement : ${HDRI_URL}`)),
    );
  });

  const modelJobs = MODEL_IDS.map(async (id) => {
    const gltf = await gltfLoader.loadAsync(`/assets/models/${id}/${id}_1k.gltf`);
    const model = gltf.scene;
    model.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of materials) {
        const std = mat as THREE.MeshStandardMaterial;
        for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap'] as const) {
          const tex = std[slot];
          if (tex) tex.anisotropy = MAX_ANISOTROPY;
        }
      }
    });
    models[id] = model;
  });

  const [, hdri] = await Promise.all([
    Promise.all([...textureJobs, ...modelJobs]),
    hdriPromise,
  ]);

  return {
    floor: sets.floor!,
    wall: sets.wall!,
    gunMetal: sets.gunMetal!,
    hdri,
    models,
  };
}

export interface PBRMaterialOptions {
  normalScale?: number;
  aoIntensity?: number;
  envMapIntensity?: number;
  color?: number;
}

/**
 * Matériau PBR à partir d'un set scanné. La map ARM de Poly Haven combine
 * AO (canal R), rugosité (G) et métalness (B) — exactement les canaux que
 * three.js lit pour aoMap / roughnessMap / metalnessMap. Les scalaires
 * roughness/metalness sont laissés à 1 pour que les maps pilotent tout.
 */
export function pbrMaterial(
  set: PBRSet,
  opts: PBRMaterialOptions = {},
): THREE.MeshStandardMaterial {
  const ns = opts.normalScale ?? 1;
  return new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xffffff,
    map: set.map,
    normalMap: set.normalMap,
    roughnessMap: set.armMap,
    metalnessMap: set.armMap,
    aoMap: set.armMap,
    roughness: 1,
    metalness: 1,
    normalScale: new THREE.Vector2(ns, ns),
    aoMapIntensity: opts.aoIntensity ?? 0.8,
    envMapIntensity: opts.envMapIntensity ?? 1,
  });
}
