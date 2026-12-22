import * as THREE from 'three/webgpu';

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
