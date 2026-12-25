import * as THREE from 'three/webgpu';
import type { Level } from '../world/Level';

export interface NavPoint {
  x: number;
  z: number;
}

export interface NavGridOptions {
  /** Taille de cellule en mètres (défaut : calculée pour plafonner la grille). */
  cellSize?: number;
  /** Rayon de l'agent : les obstacles sont gonflés de cette valeur. */
  agentRadius?: number;
  /** Nombre maximal de cellules par axe (mémoire et coût A*). */
  maxCellsPerAxis?: number;
}

interface HeapNode {
  index: number;
  f: number;
}

/** Tas binaire minimal (file de priorité pour A*). */
class MinHeap {
  private readonly items: HeapNode[] = [];

  get size(): number {
    return this.items.length;
  }

  push(node: HeapNode): void {
    const a = this.items;
    a.push(node);
    let i = a.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (a[parent].f <= a[i].f) break;
      [a[parent], a[i]] = [a[i], a[parent]];
      i = parent;
    }
  }

  pop(): HeapNode | undefined {
    const a = this.items;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < a.length && a[l].f < a[smallest].f) smallest = l;
        if (r < a.length && a[r].f < a[smallest].f) smallest = r;
        if (smallest === i) break;
        [a[smallest], a[i]] = [a[i], a[smallest]];
        i = smallest;
      }
    }
    return top;
  }
}

/**
 * Grille de navigation 2D construite depuis les colliders d'un niveau.
 *
 * Phase 3 (IA & navigation) : les zombies ne se contentent plus de foncer
 * droit sur le joueur — ils calculent un chemin A* qui contourne les murs,
 * les bâtiments et les props, puis le lissent par ligne de vue.
 *
 * - Cellules marquées depuis `level.colliders` (Box3), gonflées du rayon de
 *   l'agent. Les dalles au sol et les linteaux au-dessus de la tête sont
 *   ignorés : on regarde si la boîte gêne un corps entre 0,45 m et 1,8 m
 *   au-dessus du sol local (compatible MNT et futurs intérieurs).
 * - `hasLineOfSight` échantillonne le segment : sert à la poursuite directe
 *   et au lissage des chemins.
 * - `findPath` : A* 8 directions sans coupe de coin + lissage "string pulling".
 *
 * Coût : construction unique par niveau (statique), A* à la demande, quelques
 * centaines de microsecondes à quelques millisecondes selon la distance.
 */
export class NavGrid {
  readonly cellSize: number;
  readonly minX: number;
  readonly minZ: number;
  readonly cols: number;
  readonly rows: number;
  readonly agentRadius: number;

  private readonly blocked: Uint8Array;
  // État A* en Maps : seul le coût des nœuds réellement visités est payé.
  // Avec des typed arrays sur toute la grille, une map de 800 m à 0,4 m de
  // cellule coûterait ~70 Mo rien que pour la recherche.
  private gScore = new Map<number, number>();
  private cameFrom = new Map<number, number>();
  private closed = new Set<number>();

  private constructor(
    minX: number,
    minZ: number,
    cols: number,
    rows: number,
    cellSize: number,
    agentRadius: number,
  ) {
    this.minX = minX;
    this.minZ = minZ;
    this.cols = cols;
    this.rows = rows;
    this.cellSize = cellSize;
    this.agentRadius = agentRadius;
    this.blocked = new Uint8Array(cols * rows);
  }

  /** Construit la grille d'un niveau (une fois, les colliders sont statiques). */
  static build(level: Level, options: NavGridOptions = {}): NavGrid {
    const agentRadius = options.agentRadius ?? 0.3;
    const maxCells = options.maxCellsPerAxis ?? 2048;

    // Emprise : bounds explicite, sinon enveloppe des colliders et des points
    // d'intérêt (départ, spawns), avec une marge.
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    const include = (x: number, z: number) => {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    };
    const bounds = level.bounds;
    if (bounds) {
      include(bounds.minX, bounds.minZ);
      include(bounds.maxX, bounds.maxZ);
    }
    for (const box of level.colliders) {
      include(box.min.x, box.min.z);
      include(box.max.x, box.max.z);
    }
    for (const p of [level.playerStart, ...level.spawnPoints, ...level.pickupPoints]) include(p.x, p.z);
    if (!Number.isFinite(minX)) {
      minX = -20;
      maxX = 20;
      minZ = -20;
      maxZ = 20;
    }
    const margin = 3;
    minX -= margin;
    minZ -= margin;
    maxX += margin;
    maxZ += margin;

    const spanX = Math.max(maxX - minX, 4);
    const spanZ = Math.max(maxZ - minZ, 4);
    const cellSize = Math.max(options.cellSize ?? 0.35, spanX / maxCells, spanZ / maxCells);
    const cols = Math.max(1, Math.ceil(spanX / cellSize));
    const rows = Math.max(1, Math.ceil(spanZ / cellSize));
    const grid = new NavGrid(minX, minZ, cols, rows, cellSize, agentRadius);

    // Obstacles : on ne retient que ce qui gêne un corps debout.
    const box = new THREE.Box3();
    for (const collider of level.colliders) {
      box.copy(collider);
      const cx = (box.min.x + box.max.x) / 2;
      const cz = (box.min.z + box.max.z) / 2;
      const groundY = level.getGroundHeight(cx, cz);
      const top = box.max.y - groundY;
      const bottom = box.min.y - groundY;
      if (top <= 0.45) continue; // dalles, seuils, petits obstacles franchissables
      if (bottom >= 1.8) continue; // linteaux, toits, passerelles au-dessus
      grid.markBox(box.min.x - agentRadius, box.min.z - agentRadius, box.max.x + agentRadius, box.max.z + agentRadius);
    }
    return grid;
  }

  private markBox(minX: number, minZ: number, maxX: number, maxZ: number): void {
    const c0 = this.colOf(minX);
    const c1 = this.colOf(maxX);
    const r0 = this.rowOf(minZ);
    const r1 = this.rowOf(maxZ);
    for (let r = Math.max(r0, 0); r <= Math.min(r1, this.rows - 1); r++) {
      for (let c = Math.max(c0, 0); c <= Math.min(c1, this.cols - 1); c++) {
        this.blocked[r * this.cols + c] = 1;
      }
    }
  }

  private colOf(x: number): number {
    return Math.floor((x - this.minX) / this.cellSize);
  }

  private rowOf(z: number): number {
    return Math.floor((z - this.minZ) / this.cellSize);
  }

  private centerOf(index: number): NavPoint {
    const c = index % this.cols;
    const r = (index - c) / this.cols;
    return { x: this.minX + (c + 0.5) * this.cellSize, z: this.minZ + (r + 0.5) * this.cellSize };
  }

  isBlockedCell(col: number, row: number): boolean {
    if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return true;
    return this.blocked[row * this.cols + col] === 1;
  }

  isBlockedWorld(x: number, z: number): boolean {
    return this.isBlockedCell(this.colOf(x), this.rowOf(z));
  }

  /** Cellule libre la plus proche (recherche en anneaux), ou null. */
  nearestWalkable(x: number, z: number, maxRadiusCells = 12): NavPoint | null {
    const c0 = this.colOf(x);
    const r0 = this.rowOf(z);
    if (!this.isBlockedCell(c0, r0)) return { x, z };
    for (let radius = 1; radius <= maxRadiusCells; radius++) {
      for (let dr = -radius; dr <= radius; dr++) {
        for (let dc = -radius; dc <= radius; dc++) {
          if (Math.max(Math.abs(dr), Math.abs(dc)) !== radius) continue;
          if (!this.isBlockedCell(c0 + dc, r0 + dr)) {
            return this.centerOf((r0 + dr) * this.cols + (c0 + dc));
          }
        }
      }
    }
    return null;
  }

  /** Ligne de vue 2D : vrai si aucun obstacle ne coupe le segment. */
  hasLineOfSight(ax: number, az: number, bx: number, bz: number): boolean {
    const dx = bx - ax;
    const dz = bz - az;
    const dist = Math.hypot(dx, dz);
    // Échantillonnage fin : un pas trop grand sautait des cellules bloquées
    // fines et le lissage faisait traverser un obstacle.
    const steps = Math.max(1, Math.ceil(dist / (this.cellSize * 0.3)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (this.isBlockedWorld(ax + dx * t, az + dz * t)) return false;
    }
    return true;
  }

  /**
   * Chemin A* de (sx,sz) à (gx,gz), lissé par ligne de vue.
   * Renvoie les points à suivre (sans le point de départ), ou null si aucun
   * chemin n'existe. Les extrémités bloquées sont ramenées à la cellule libre
   * la plus proche.
   */
  findPath(sx: number, sz: number, gx: number, gz: number, maxIterations = 20000): NavPoint[] | null {
    const start = this.nearestWalkable(sx, sz);
    const goal = this.nearestWalkable(gx, gz);
    if (!start || !goal) return null;
    if (this.hasLineOfSight(start.x, start.z, goal.x, goal.z)) return [{ x: gx, z: gz }];

    const startIndex = this.rowOf(start.z) * this.cols + this.colOf(start.x);
    const goalIndex = this.rowOf(goal.z) * this.cols + this.colOf(goal.x);
    if (startIndex === goalIndex) return [{ x: gx, z: gz }];

    this.gScore = new Map<number, number>();
    this.cameFrom = new Map<number, number>();
    this.closed = new Set<number>();
    const heap = new MinHeap();
    const goalCol = goalIndex % this.cols;
    const goalRow = (goalIndex - goalCol) / this.cols;
    const heuristic = (index: number): number => {
      const c = index % this.cols;
      const r = (index - c) / this.cols;
      const dx = Math.abs(c - goalCol);
      const dz = Math.abs(r - goalRow);
      return (dx + dz) + (Math.SQRT2 - 2) * Math.min(dx, dz);
    };

    this.gScore.set(startIndex, 0);
    this.cameFrom.set(startIndex, -1);
    heap.push({ index: startIndex, f: heuristic(startIndex) });

    let iterations = 0;
    let found = false;
    while (heap.size > 0 && iterations < maxIterations) {
      iterations += 1;
      const current = heap.pop()!;
      const index = current.index;
      if (this.closed.has(index)) continue;
      this.closed.add(index);
      if (index === goalIndex) {
        found = true;
        break;
      }
      const col = index % this.cols;
      const row = (index - col) / this.cols;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dc === 0 && dr === 0) continue;
          const nc = col + dc;
          const nr = row + dr;
          if (this.isBlockedCell(nc, nr)) continue;
          // Pas de coupe de coin : les deux cases orthogonales doivent être libres
          if (dc !== 0 && dr !== 0) {
            if (this.isBlockedCell(col + dc, row) || this.isBlockedCell(col, row + dr)) continue;
          }
          const next = nr * this.cols + nc;
          if (this.closed.has(next)) continue;
          const step = dc !== 0 && dr !== 0 ? Math.SQRT2 : 1;
          const tentative = (this.gScore.get(index) ?? Infinity) + step;
          if (tentative < (this.gScore.get(next) ?? Infinity)) {
            this.gScore.set(next, tentative);
            this.cameFrom.set(next, index);
            heap.push({ index: next, f: tentative + heuristic(next) });
          }
        }
      }
    }
    if (!found) return null;

    // Reconstruction (cellules -> centres monde), puis lissage.
    const raw: NavPoint[] = [];
    let cursor = goalIndex;
    let guard = 0;
    while (cursor !== -1 && guard < this.cols * this.rows) {
      raw.push(this.centerOf(cursor));
      cursor = this.cameFrom.get(cursor) ?? -1;
      guard += 1;
      if (cursor === startIndex) {
        raw.push(this.centerOf(startIndex));
        break;
      }
    }
    raw.reverse();
    raw.push({ x: gx, z: gz });

    // String pulling : on saute au point visible le plus lointain.
    const smoothed: NavPoint[] = [];
    let anchor = { x: sx, z: sz };
    let i = 0;
    while (i < raw.length) {
      let farthest = i;
      for (let j = raw.length - 1; j > i; j--) {
        if (this.hasLineOfSight(anchor.x, anchor.z, raw[j].x, raw[j].z)) {
          farthest = j;
          break;
        }
      }
      smoothed.push(raw[farthest]);
      anchor = raw[farthest];
      i = farthest + 1;
    }
    return smoothed;
  }

  /** Statistiques pour les tests et le debug. */
  get stats(): Record<string, number> {
    let blocked = 0;
    for (let i = 0; i < this.blocked.length; i++) blocked += this.blocked[i];
    return {
      cols: this.cols,
      rows: this.rows,
      cellSize: +this.cellSize.toFixed(3),
      cells: this.blocked.length,
      blocked,
      free: this.blocked.length - blocked,
    };
  }
}
