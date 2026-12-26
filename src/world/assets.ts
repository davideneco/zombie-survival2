import * as THREE from 'three/webgpu';
import { gunmetalTexture } from './textures';
import { mergeModelByMaterial, simplifyGeometry } from './geometry';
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
  /** Prototypes de modèles (clonés par le niveau, l'arme et les cibles). */
  models: Record<string, THREE.Group>;
  /** Clips d'animation par modèle (zombies : Idle, Walk, Attack, Death…). */
  animations: Record<string, THREE.AnimationClip[]>;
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
 */
const TEXTURE_DEFS: TextureDef[] = [
  { key: 'floor', id: 'concrete_floor_worn_001', repeat: [40, 40] },
  { key: 'wall', id: 'concrete_wall_005', repeat: [1, 1] },
  // Arme : UV box-projetés en unités de tuile → repeat 1,1 + RepeatWrapping
  { key: 'gunMetal', id: 'metal_plate_02', repeat: [1, 1] },
];

/** Modèles glTF scannés Poly Haven (CC0, 1K). */
const MODEL_IDS = [
  'wooden_crate_01',
  'old_military_crate',
  'Barrel_01',
  'ammo_box',
  'concrete_road_barrier',
  'metal_jerrycan',
  'plastic_crate_01',
];

/** Modèles GLB : arme et drone (Poly Pizza / archive Google Poly),
 *  zombie Walker (Vinish.Dev, CC BY 4.0) et infected (Rikindle3D, CC0).
 *  Crédits détaillés dans le README. */
const GLB_MODELS: Record<string, string> = {
  weapon_m4: '/assets/models/weapon_m4/weapon_m4.glb',
  drone_quad: '/assets/models/drone_quad/drone_quad.glb',
  zombie_walker: '/assets/models/zombie_walker/zombie_walker.glb',
  zombie_infected: '/assets/models/zombie_infected/zombie_infected.glb',
};

const HDRI_URL = '/assets/hdri/kloofendal_48d_partly_cloudy_puresky_1k.hdr';
const MAX_ANISOTROPY = 8;

/**
 * Textures améliorées du zombie (upscale 2× + unsharp mask, voir
 * .cache/enhance_tex.cjs) : les textures embarquées du GLB sont minuscules
 * (256-512 px, JPEG très compressé) et donnaient un rendu flou de près.
 * Correspondance nom de matériau glTF → textures de override.
 */
const ZOMBIE_TEX: Record<string, { map?: string; normalMap?: string }> = {
  Skin: { map: 'skin', normalMap: 'skin_normal' },
  Eye: { map: 'eye' },
  Hair_Dark: { map: 'hair', normalMap: 'hair_normal' },
  Shirt_Blue: { map: 'weave', normalMap: 'weave_normal' },
  Sneaker: { map: 'weave', normalMap: 'weave_normal' },
  Denim: { map: 'denim', normalMap: 'denim_normal' },
};

/** Applique les textures améliorées aux matériaux du zombie (par nom). */
async function applyZombieTextureOverrides(
  model: THREE.Group | undefined,
  texLoader: THREE.TextureLoader,
): Promise<void> {
  if (!model) return;
  const cache = new Map<string, Promise<THREE.Texture>>();
  const load = (name: string, srgb: boolean): Promise<THREE.Texture> => {
    const key = `${name}:${srgb}`;
    if (!cache.has(key)) {
      cache.set(
        key,
        new Promise((resolve, reject) => {
          texLoader.load(
            `/assets/models/zombie_walker/tex/${name}.jpg`,
            (t) => {
              t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
              t.anisotropy = 16;
              resolve(t);
            },
            undefined,
            () => reject(new Error(`Texture zombie introuvable : ${name}`)),
          );
        }),
      );
    }
    return cache.get(key)!;
  };

  const jobs: Promise<void>[] = [];
  model.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      const def = ZOMBIE_TEX[mat.name];
      if (!def) continue;
      const std = mat as THREE.MeshStandardMaterial;
      if (def.map) {
        jobs.push(load(def.map, true).then((t) => { std.map = t; std.needsUpdate = true; }));
      }
      if (def.normalMap) {
        jobs.push(
          load(def.normalMap, false).then((t) => {
            std.normalMap = t;
            std.normalScale.set(1, 1);
            std.needsUpdate = true;
          }),
        );
      }
      std.envMapIntensity = 0.9;
    }
  });
  await Promise.all(jobs);
}

/**
 * Budget de simplification des props scannés : fraction de triangles
 * conservée. Les scans Poly Haven sont très denses (barrière béton :
 * 61k tris, jerrycan : 20k) pour des objets de 1-2 m ; la simplification
 * meshoptimizer préserve UV/normales et le détail de surface reste porté
 * par les normal maps. Barrel_01 (2,7k tris) est déjà léger : inchangé.
 */
const PROP_SIMPLIFY: Record<string, number> = {
  concrete_road_barrier: 0.1,
  metal_jerrycan: 0.15,
  plastic_crate_01: 0.15,
  old_military_crate: 0.18,
  wooden_crate_01: 0.5,
  ammo_box: 0.5,
};

/**
 * Optimise un prop scanné au chargement (sans toucher aux fichiers de
 * public/assets) : fusion des primitives par matériau (moins de draw
 * calls) puis simplification de la géométrie (moins de triangles).
 * Retourne un groupe d'un mesh par matériau, utilisable comme avant
 * (clone, traverse) par le niveau et les pickups.
 */
async function optimizePropModel(model: THREE.Group, key: string): Promise<THREE.Group> {
  const parts = mergeModelByMaterial(model);
  const keep = PROP_SIMPLIFY[key] ?? 1;
  const optimized = new THREE.Group();
  optimized.name = model.name;
  for (const part of parts) {
    const geometry = await simplifyGeometry(part.geometry, keep);
    if (geometry !== part.geometry) part.geometry.dispose();
    const mesh = new THREE.Mesh(geometry, part.material);
    mesh.name = `${key}_fusionne`;
    optimized.add(mesh);
  }
  return optimized;
}

/** Ombres + anisotropie sur tous les meshes d'un modèle. */
function prepareModel(model: THREE.Group): void {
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
}

/**
 * Matériaux de l'arme : albedo contrôlé (acier bleui / polymère) + normal
 * map et roughness map du scan métal (rayures, usure) projetées en
 * box-mapping. Pas de diffuse du scan (trop rouillé/sombre pour une arme) :
 * le détail vient des maps de surface, la teinte reste maîtrisée.
 * Les UV sont bakés par WeaponRig en unités de tuile.
 */
export function enhanceWeaponMaterials(model: THREE.Group, gunMetal: PBRSet): void {
  const PART_PARAMS: Record<string, { color: number; metalness: number; roughness: number }> = {
    // Teintes claires : un métal sombre (metalness élevé + albedo foncé) rend
    // quasi noir sans environnement très lumineux. On garde le détail des maps
    // de surface et on laisse la lumière dessiner les volumes.
    Primary: { color: 0x6f7681, metalness: 0.45, roughness: 0.42 }, // carcasse : acier bleui
    Secondary: { color: 0x4a5058, metalness: 0.15, roughness: 0.55 }, // polymère
    Highlight: { color: 0x9aa3ad, metalness: 0.6, roughness: 0.32 }, // métal usé clair
    // Lame de couteau (modèle procédural, phase 5) : acier poli plus clair.
    Blade: { color: 0xc9ced6, metalness: 0.85, roughness: 0.28 },
    // Polymère sombre des poignées procédurales (pistolet, couteau) : très
    // peu métallique pour ne pas capter le fill light du viewmodel.
    Grip: { color: 0x24272c, metalness: 0.05, roughness: 0.75 },
  };
  const cache = new Map<string, THREE.MeshStandardMaterial>();
  // Détail d'albedo procédural (métal brossé, rayures) : sans lui l'arme est
  // une surface plane qui ressemble à du plastique.
  const detail = gunmetalTexture();
  model.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const next = materials.map((mat) => {
      const std = mat as THREE.MeshStandardMaterial;
      let m = cache.get(std.name);
      if (!m) {
        const params = PART_PARAMS[std.name] ?? PART_PARAMS.Primary;
        m = new THREE.MeshStandardMaterial({
          color: params.color,
          map: detail,
          normalMap: gunMetal.normalMap,
          normalScale: new THREE.Vector2(1.0, 1.0),
          roughnessMap: gunMetal.armMap,
          roughness: params.roughness,
          metalness: params.metalness,
          envMapIntensity: 1.25,
        });
        cache.set(std.name, m);
      }
      return m;
    });
    mesh.material = Array.isArray(mesh.material) ? next : next[0];
  });
}

/** PBR du drone : métal peint, reflections HDRI discrètes. */
function enhanceDroneMaterials(model: THREE.Group): void {
  model.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of materials) {
      const std = mat as THREE.MeshStandardMaterial;
      std.metalness = 0.35;
      std.roughness = 0.55;
      std.envMapIntensity = 1.0;
    }
  });
}

/**
 * Charge tous les assets du jeu (textures PBR, HDRI, modèles glTF/GLB)
 * avec une progression. À appeler avant de construire la Game.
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
  const animations: Record<string, THREE.AnimationClip[]> = {};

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
    const model = await optimizePropModel(gltf.scene, id);
    prepareModel(model);
    models[id] = model;
  });

  // Le set métal de l'arme doit être prêt avant l Enhancement des matériaux GLB
const gunMetalReady = Promise.all(textureJobs).then(() => sets.gunMetal!);

  const glbJobs = Object.entries(GLB_MODELS).map(async ([key, url]) => {
    const gltf = await gltfLoader.loadAsync(url);
    const model = gltf.scene;
    prepareModel(model);
    if (key === 'weapon_m4') enhanceWeaponMaterials(model, await gunMetalReady);
    if (key === 'drone_quad') enhanceDroneMaterials(model);
    models[key] = model;
    animations[key] = gltf.animations;
  });

  const [, hdri] = await Promise.all([
    Promise.all([...textureJobs, ...modelJobs, ...glbJobs]).then(() =>
      applyZombieTextureOverrides(models['zombie_walker'], texLoader),
    ),
    hdriPromise,
  ]);

  return {
    floor: sets.floor!,
    wall: sets.wall!,
    gunMetal: sets.gunMetal!,
    hdri,
    models,
    animations,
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
