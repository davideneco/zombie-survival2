import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { SimplifyModifier } from 'three/addons/modifiers/SimplifyModifier.js';

/** Copie l'UV principal dans uv1 (canal requis par aoMap). */
export function ensureUV1(geo: THREE.BufferGeometry): void {
  const uv = geo.getAttribute('uv');
  if (uv && !geo.getAttribute('uv1')) {
    geo.setAttribute('uv1', uv.clone());
  }
}

/**
 * Remet à l'échelle les UV d'un BoxGeometry (1 segment) pour obtenir une
 * densité de texels uniforme quelle que soit la taille de la boîte.
 * `tile` = taille d'une tuile de texture en mètres.
 *
 * Ordre des faces de BoxGeometry : +x, -x, +y, -y, +z, -z,
 * 4 sommets par face (1 segment).
 */
export function boxUV(
  geo: THREE.BoxGeometry,
  w: number,
  h: number,
  d: number,
  tile: number,
): void {
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
  const faceDims: [number, number][] = [
    [d, h], // +x : u le long de z, v le long de y
    [d, h], // -x
    [w, d], // +y : u le long de x, v le long de z
    [w, d], // -y
    [w, h], // +z : u le long de x, v le long de y
    [w, h], // -z
  ];
  for (let f = 0; f < 6; f++) {
    const [fw, fh] = faceDims[f];
    for (let i = 0; i < 4; i++) {
      const idx = f * 4 + i;
      uv.setXY(idx, (uv.getX(idx) * fw) / tile, (uv.getY(idx) * fh) / tile);
    }
  }
  uv.needsUpdate = true;
}

/**
 * Bake des UV "box-projetés" dans une géométrie quelconque (utile pour
 * les modèles GLB sans UV exploitables) : pour chaque sommet, on projette
 * sa position sur le plan perpendiculaire à l'axe dominant de sa normale.
 * `matrix` transforme les positions locales vers l'espace de référence
 * (ex. espace du rig, en mètres) et `tile` est la taille d'une tuile de
 * texture dans cet espace. Les UV résultants sont en unités de tuile
 * (texture en RepeatWrapping, repeat 1,1).
 */
export function boxProjectUV(
  geo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  tile: number,
): void {
  const pos = geo.getAttribute('position');
  const nor = geo.getAttribute('normal');
  if (!pos || !nor) return;

  const uv = new Float32Array(pos.count * 2);
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrix);

  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(matrix);
    n.fromBufferAttribute(nor, i).applyMatrix3(normalMatrix).normalize();

    const ax = Math.abs(n.x);
    const ay = Math.abs(n.y);
    const az = Math.abs(n.z);

    let u: number;
    let w: number;
    if (ax >= ay && ax >= az) {
      u = v.z;
      w = v.y; // face X → projection ZY
    } else if (ay >= ax && ay >= az) {
      u = v.x;
      w = v.z; // face Y → projection XZ
    } else {
      u = v.x;
      w = v.y; // face Z → projection XY
    }
    uv[i * 2] = u / tile;
    uv[i * 2 + 1] = w / tile;
  }

  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

/**
 * Fusionne les meshes d'un modèle glTF par matériau, en coordonnées locales
 * de la racine. Les scans Poly Haven répartissent un même matériau sur
 * plusieurs primitives (1 draw call chacune, parfois des nœuds dupliqués) :
 * les fusionner réduit les draw calls sans changer le rendu. Les
 * transformations des nœuds sont bakées dans les géométries ; seuls
 * position/normal/uv sont conservés (attributs des scans, suffisants pour
 * du MeshStandardMaterial — les tangentes sont recalculées par le shader).
 */
export function mergeModelByMaterial(
  root: THREE.Object3D,
): { geometry: THREE.BufferGeometry; material: THREE.Material | THREE.Material[] }[] {
  root.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const relative = new THREE.Matrix4();
  const byMaterial = new Map<THREE.Material | THREE.Material[], THREE.BufferGeometry[]>();

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const material = mesh.material as THREE.Material | THREE.Material[];
    // Géométrie clonée puis transformée dans l'espace de la racine.
    const geometry = mesh.geometry.clone();
    relative.multiplyMatrices(invRoot, mesh.matrixWorld);
    geometry.applyMatrix4(relative);
    // Attributs normalisés : mergeGeometries exige le même jeu partout.
    for (const name of Object.keys(geometry.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'uv') {
        geometry.deleteAttribute(name);
      }
    }
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
    if (!geometry.getAttribute('uv')) {
      const count = geometry.getAttribute('position').count;
      geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    }
    if (!geometry.getIndex()) {
      const count = geometry.getAttribute('position').count;
      const index = new Uint32Array(count);
      for (let i = 0; i < count; i++) index[i] = i;
      geometry.setIndex(new THREE.BufferAttribute(index, 1));
    }
    geometry.morphAttributes = {};
    const list = byMaterial.get(material);
    if (list) list.push(geometry);
    else byMaterial.set(material, [geometry]);
  });

  const parts: { geometry: THREE.BufferGeometry; material: THREE.Material | THREE.Material[] }[] = [];
  for (const [material, geometries] of byMaterial) {
    const merged = geometries.length === 1 ? geometries[0] : mergeGeometries(geometries, false);
    if (geometries.length > 1) for (const g of geometries) g.dispose();
    if (!merged) continue;
    parts.push({ geometry: merged, material });
  }
  return parts;
}

/**
 * Simplification de maillage par meshoptimizer (SimplifyModifier) en
 * conservant tous les attributs : normales et UV participent à la métrique
 * d'erreur, les collapses qui déformeraient l'ombrage ou les coutures de
 * texture sont pénalisés. `keepRatio` = fraction de triangles conservée.
 * Le détail de surface des scans reste porté par les normal maps.
 */
export async function simplifyGeometry(
  geometry: THREE.BufferGeometry,
  keepRatio: number,
): Promise<THREE.BufferGeometry> {
  const position = geometry.getAttribute('position');
  const index = geometry.getIndex();
  if (keepRatio >= 1 || !position || !index) return geometry;
  const triangles = index.count / 3;
  const target = Math.max(4, Math.floor(triangles * keepRatio));
  // SimplifyModifier.count = nombre de sommets à supprimer (approx.) ;
  // le ratio vise le nombre d'indices, d'où cette conversion.
  const remove = Math.floor(position.count * (1 - target / triangles));
  if (remove <= 0) return geometry;
  const simplified = await new SimplifyModifier().modify(geometry, remove);
  simplified.computeBoundingBox();
  simplified.computeBoundingSphere();
  return simplified;
}
