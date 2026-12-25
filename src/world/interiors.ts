import * as THREE from 'three/webgpu';

/**
 * Génération procédurale de bâtiments **visitable** (phase 6) :
 * coquille avec portes et fenêtres, cloisons intérieures avec passages,
 * sol et toit, et colliders correspondants.
 *
 * Le prototype Romaniargues extrudait chaque emprise OSM en un volume plein :
 * impossible d'entrer. Ici chaque bâtiment est construit en panneaux :
 * - murs extérieurs en segments (pour que les AABB des colliders épousent les
 *   murs diagonaux), avec une **porte** sur le côté le plus proche d'un point
 *   de référence et des **fenêtres** régularisées sur les autres côtés ;
 * - cloisons intérieures percées d'un passage ;
 * - sol plat et toit, avec `floorY` exposé pour que le joueur marche sur le
 *   sol du bâtiment et non sur le MNT.
 *
 * Tout est déterministe (pas de hasard) : deux chargements donnent la même map.
 * Les géométries sont renvoyées par matériau pour être fusionnées par l'appelant
 * (quelques draw calls pour toute la map).
 */

export interface FootprintBuilding {
  id: number;
  x: number;
  z: number;
  polygon: [number, number][];
  height: number;
  baseY?: number;
}

export type ShellMaterial = 'facade' | 'interior' | 'floor' | 'roof' | 'frame';

export interface ShellResult {
  /** Géométries en coordonnées monde, groupées par matériau. */
  geometries: Record<ShellMaterial, THREE.BufferGeometry[]>;
  /** Colliders monde (murs, cloisons) — les passages restent libres. */
  colliders: THREE.Box3[];
  /** Positions des portes (centre, largeur, angle) pour les tests et les props. */
  doors: { x: number; z: number; width: number; angle: number }[];
  /** Sol intérieur, ou null si le bâtiment reste un volume plein. */
  floor: { polygon: [number, number][]; floorY: number; minX: number; maxX: number; minZ: number; maxZ: number } | null;
  /** Points intérieurs libres pour placer du mobilier. */
  interiorPoints: { x: number; z: number; y: number }[];
  /** Surface au sol en m². */
  area: number;
}

export interface ShellOptions {
  /** Hauteur du sol retenue pour le plancher (terrain au niveau de la porte). */
  floorY: number;
  /** Bas des murs, pour ne pas flotter sur une pente. */
  foundationY: number;
  /** Point de référence pour choisir le côté de la porte (départ, route…). */
  doorReference?: { x: number; z: number };
  wallThickness?: number;
  doorWidth?: number;
  windowWidth?: number;
  /** Surface minimale pour créer un intérieur (en dessous : volume plein). */
  minArea?: number;
  /** Haut des murs minimale (évite qu'un bâtiment soit enterré en pente). */
  minWallTop?: number;
}

// Panneaux courts : l'AABB d'un mur diagonal déborde d'autant moins dans
// l'ouverture des portes (1,2 m bouchait le passage pour le joueur).
const MAX_SEGMENT = 0.6;

function signedArea(points: [number, number][]): number {
  let a = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, z1] = points[i];
    const [x2, z2] = points[(i + 1) % points.length];
    a += x1 * z2 - x2 * z1;
  }
  return a / 2;
}

function cleanPolygon(polygon: [number, number][]): [number, number][] {
  const pts = polygon.slice();
  if (pts.length > 1) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6) pts.pop();
  }
  // Sens anti-horaire (aire positive) pour des normales cohérentes
  if (signedArea(pts) < 0) pts.reverse();
  return pts;
}

/** Panneau de mur orienté : boîte tournée autour de Y, en coordonnées monde. */
function wallPanel(
  cx: number,
  cz: number,
  length: number,
  height: number,
  bottomY: number,
  thickness: number,
  angle: number,
): { geometry: THREE.BufferGeometry; collider: THREE.Box3 } {
  const geometry = new THREE.BoxGeometry(length, height, thickness);
  geometry.rotateY(angle);
  geometry.translate(cx, bottomY + height / 2, cz);
  const collider = new THREE.Box3().setFromBufferAttribute(
    geometry.getAttribute('position') as THREE.BufferAttribute,
  );
  return { geometry, collider };
}

export function computeBuildingShell(building: FootprintBuilding, options: ShellOptions): ShellResult {
  const empty: ShellResult = {
    geometries: { facade: [], interior: [], floor: [], roof: [], frame: [] },
    colliders: [],
    doors: [],
    floor: null,
    interiorPoints: [],
    area: 0,
  };
  const points = cleanPolygon(building.polygon);
  if (points.length < 3) return empty;
  const area = Math.abs(signedArea(points));
  const minArea = options.minArea ?? 18;
  const height = Math.max(2.4, building.height);
  if (area < minArea || height < 2.5) return { ...empty, area };

  const thickness = options.wallThickness ?? 0.24;
  const windowWidth = options.windowWidth ?? 1.1;
  const floorY = options.floorY;
  const foundationY = Math.min(options.foundationY, floorY) - 0.25;
  const wallTop = Math.max(floorY + height, options.minWallTop ?? floorY + height);

  const result: ShellResult = {
    geometries: { facade: [], interior: [], floor: [], roof: [], frame: [] },
    colliders: [],
    doors: [],
    floor: null,
    interiorPoints: [],
    area,
  };

  const xs = points.map((p) => p[0]);
  const zs = points.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);

  // --- Choix du côté de la porte : le plus proche du point de référence,
  //     mais toujours sur un côté assez long pour la laisser passer ---
  const reference = options.doorReference ?? { x: building.x, z: building.z + 30 };
  const edgeLengths = points.map((a, i) => {
    const b = points[(i + 1) % points.length];
    return Math.hypot(b[0] - a[0], b[1] - a[1]);
  });
  let doorEdge = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < points.length; i++) {
    if (edgeLengths[i] < 2.2) continue;
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const d = Math.hypot((a[0] + b[0]) / 2 - reference.x, (a[1] + b[1]) / 2 - reference.z);
    if (d < bestDistance) {
      bestDistance = d;
      doorEdge = i;
    }
  }
  if (doorEdge < 0) {
    // Repli : le côté le plus long (petite emprise irrégulière)
    doorEdge = edgeLengths.indexOf(Math.max(...edgeLengths));
  }
  // Largeur de porte adaptée au côté (toujours un passage franchissable)
  const doorWidth = Math.max(1.2, Math.min(options.doorWidth ?? 2.1, edgeLengths[doorEdge] - 1.1));

  const pushPanel = (
    material: ShellMaterial,
    cx: number,
    cz: number,
    length: number,
    panelHeight: number,
    bottomY: number,
    angle: number,
    collide = true,
  ) => {
    if (length <= 0.05 || panelHeight <= 0.02) return;
    // Découpe en panneaux courts : les AABB des colliders suivent les murs
    // diagonaux au lieu de les englober largement.
    const count = Math.max(1, Math.ceil(length / MAX_SEGMENT));
    const segmentLength = length / count;
    const dirX = Math.cos(angle);
    const dirZ = -Math.sin(angle);
    for (let i = 0; i < count; i++) {
      const offset = -length / 2 + segmentLength * (i + 0.5);
      const px = cx + dirX * offset;
      const pz = cz + dirZ * offset;
      const panel = wallPanel(px, pz, segmentLength * 1.02, panelHeight, bottomY, thickness, angle);
      result.geometries[material].push(panel.geometry);
      if (collide) result.colliders.push(panel.collider);
    }
  };

  // --- Murs extérieurs, ouvertures comprises ---
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const length = Math.hypot(dx, dz);
    if (length < 0.6) continue;
    const angle = Math.atan2(-dz, dx); // rotation Y pour aligner X sur le segment
    const mx = (a[0] + b[0]) / 2;
    const mz = (a[1] + b[1]) / 2;

    // Ouvertures le long du mur : [début, fin, type]
    const openings: { start: number; end: number; kind: 'door' | 'window' }[] = [];
    if (i === doorEdge && length > doorWidth + 0.6) {
      const center = length / 2;
      openings.push({ start: center - doorWidth / 2, end: center + doorWidth / 2, kind: 'door' });
      result.doors.push({ x: mx, z: mz, width: doorWidth, angle });
    } else if (length > 3.4 && height > 2.7) {
      const count = Math.max(1, Math.floor(length / 3.6));
      for (let k = 0; k < count; k++) {
        const center = (length / (count + 1)) * (k + 1);
        openings.push({ start: center - windowWidth / 2, end: center + windowWidth / 2, kind: 'window' });
      }
    }
    openings.sort((p, q) => p.start - q.start);

    let cursor = 0;
    const solid = (from: number, to: number, bottom: number, top: number, material: ShellMaterial = 'facade') => {
      const len = to - from;
      if (len <= 0.05 || top - bottom <= 0.02) return;
      const offset = (from + to) / 2 - length / 2;
      const dirX = Math.cos(angle);
      const dirZ = -Math.sin(angle);
      pushPanel(material, mx + dirX * offset, mz + dirZ * offset, len, top - bottom, bottom, angle);
    };

    for (const opening of openings) {
      solid(cursor, opening.start, foundationY, wallTop);
      if (opening.kind === 'door') {
        // Linteau au-dessus de la porte (ne bloque pas le passage)
        solid(opening.start, opening.end, floorY + 2.15, wallTop);
      } else {
        // Allège en dessous et linteau au-dessus de la fenêtre
        solid(opening.start, opening.end, foundationY, floorY + 0.95);
        solid(opening.start, opening.end, floorY + 2.05, wallTop);
        // Dormant fin pour la lisibilité (sans collider)
        const frameY = floorY + 1.5;
        const offset = (opening.start + opening.end) / 2 - length / 2;
        const dirX = Math.cos(angle);
        const dirZ = -Math.sin(angle);
        pushPanel('frame', mx + dirX * offset, mz + dirZ * offset, opening.end - opening.start, 0.08, frameY, angle, false);
      }
      cursor = opening.end;
    }
    solid(cursor, length, foundationY, wallTop);
  }

  // --- Sol et toit ---
  const shape = new THREE.Shape();
  points.forEach(([x, z], index) => {
    if (index === 0) shape.moveTo(x, -z);
    else shape.lineTo(x, -z);
  });
  shape.closePath();
  const floorGeometry = new THREE.ShapeGeometry(shape);
  floorGeometry.rotateX(-Math.PI / 2);
  floorGeometry.translate(0, floorY + 0.02, 0);
  result.geometries.floor.push(floorGeometry);

  const roofGeometry = new THREE.ShapeGeometry(shape);
  roofGeometry.rotateX(-Math.PI / 2);
  roofGeometry.translate(0, wallTop, 0);
  result.geometries.roof.push(roofGeometry);

  result.floor = { polygon: points, floorY: floorY + 0.02, minX, maxX, minZ, maxZ };

  // --- Cloisons intérieures avec passage, limités au polygone réel ---
  const width = maxX - minX;
  const depth = maxZ - minZ;
  const longest = Math.max(width, depth);
  if (area > 45 && longest > 6 && Math.min(width, depth) > 4) {
    const partitions = area > 90 ? 2 : 1;
    for (let p = 1; p <= partitions; p++) {
      const ratio = p / (partitions + 1);
      const alongX = width >= depth; // cloison perpendiculaire au grand axe
      const spans = alongX
        ? clipLineToPolygon(points, 'x', minX + width * ratio)
        : clipLineToPolygon(points, 'z', minZ + depth * ratio);
      for (const [from, to] of spans) {
        const length = to - from;
        if (length < 2.6) continue;
        const gap = Math.min(1.5, length - 1.6);
        const mid = (from + to) / 2;
        const segments: [number, number][] = [
          [from, mid - gap / 2],
          [mid + gap / 2, to],
        ];
        for (const [a, b] of segments) {
          const len = b - a;
          if (len < 0.3) continue;
          const center = (a + b) / 2;
          if (alongX) {
            pushPanel('interior', minX + width * ratio, center, len, wallTop - floorY - 0.1, floorY, Math.PI / 2);
          } else {
            pushPanel('interior', center, minZ + depth * ratio, len, wallTop - floorY - 0.1, floorY, 0);
          }
        }
      }
    }
  }

  // --- Points intérieurs libres (mobilier, tests) ---
  const step = 2.2;
  for (let x = minX + 1.2; x <= maxX - 1.2; x += step) {
    for (let z = minZ + 1.2; z <= maxZ - 1.2; z += step) {
      if (!pointInPolygon(x, z, points)) continue;
      // À distance des murs
      let tooClose = false;
      for (const collider of result.colliders) {
        if (x > collider.min.x - 0.7 && x < collider.max.x + 0.7 && z > collider.min.z - 0.7 && z < collider.max.z + 0.7) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) result.interiorPoints.push({ x, z, y: floorY });
    }
  }

  return result;
}

/**
 * Segments de la ligne `axis = value` qui sont à l'intérieur du polygone.
 * Évite que les cloisons d'un bâtiment non rectangulaire dépassent des murs.
 */
function clipLineToPolygon(
  polygon: [number, number][],
  axis: 'x' | 'z',
  value: number,
): [number, number][] {
  const crossings: number[] = [];
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const av = axis === 'x' ? a[0] : a[1];
    const bv = axis === 'x' ? b[0] : b[1];
    if ((av - value) * (bv - value) > 0 || av === bv) continue;
    const t = (value - av) / (bv - av);
    crossings.push(axis === 'x' ? a[1] + t * (b[1] - a[1]) : a[0] + t * (b[0] - a[0]));
  }
  crossings.sort((p, q) => p - q);
  const spans: [number, number][] = [];
  for (let i = 0; i + 1 < crossings.length; i += 2) {
    const from = crossings[i];
    const to = crossings[i + 1];
    const mid = (from + to) / 2;
    const inside = axis === 'x' ? pointInPolygon(value, mid, polygon) : pointInPolygon(mid, value, polygon);
    if (inside && to - from > 0.2) spans.push([from, to]);
  }
  return spans;
}

export function pointInPolygon(x: number, z: number, polygon: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, zi] = polygon[i];
    const [xj, zj] = polygon[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
