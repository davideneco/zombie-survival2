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
