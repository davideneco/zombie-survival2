import * as THREE from 'three/webgpu';

/**
 * Broadphase par grille spatiale (hash de cellules XZ) pour les colliders
 * statiques d'un niveau. Construite une fois ; `level.colliders` reste la
 * source de vérité — la grille ne stocke que des indices dans ce tableau.
 *
 * Chaque Box3 est insérée dans toutes les cellules que son emprise XZ
 * touche. Une requête ne renvoie que les colliders partageant une cellule
 * avec la boîte demandée : c'est un SUR-ensemble des colliders dont
 * l'emprise intersecte cette boîte (deux AABB qui se chevauchent partagent
 * toujours au moins une cellule), jamais un sous-ensemble. La phase étroite
 * qui suit refait le test précis : les résultats de collision sont donc
 * strictement inchangés, seuls les tests inutiles sont évités.
 *
 * L'axe Y n'est pas indexé (un bâtiment traverse plusieurs étages) : les
 * tests verticaux restent en phase étroite.
 */
export class ColliderGrid {
  readonly cellSize: number;
  /** Tableau du niveau, référencé tel quel (source de vérité). */
  readonly boxes: THREE.Box3[];
  /** Cellule (col, row) -> indices des colliders qui la touchent. */
  private readonly cells = new Map<number, number[]>();
  /** Marquage par requête : déduplique un collider présent dans plusieurs cellules. */
  private readonly marks: Uint32Array;
  private stamp = 0;

  constructor(boxes: THREE.Box3[], cellSize = 4) {
    this.boxes = boxes;
    this.cellSize = cellSize;
    this.marks = new Uint32Array(boxes.length);
    boxes.forEach((box, index) => this.insert(box, index));
  }

  /** Clé de cellule sans collision tant que |col|, |row| < 32768 (±131 km à 4 m). */
  private static key(col: number, row: number): number {
    return (col + 32768) * 65536 + (row + 32768);
  }

  private insert(box: THREE.Box3, index: number): void {
    const cs = this.cellSize;
    const c0 = Math.floor(box.min.x / cs);
    const c1 = Math.floor(box.max.x / cs);
    const r0 = Math.floor(box.min.z / cs);
    const r1 = Math.floor(box.max.z / cs);
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const key = ColliderGrid.key(col, row);
        let list = this.cells.get(key);
        if (!list) {
          list = [];
          this.cells.set(key, list);
        }
        list.push(index);
      }
    }
  }

  /**
   * Nouveau marqueur de requête. Réutiliser le même marqueur entre plusieurs
   * requêtes chaînées déduplique aussi entre elles (re-quêtes en cours de
   * boucle, cf. ZombieManager.resolveCollisions).
   */
  newStamp(): number {
    // Évite le débordement du Uint32 après ~4 milliards de requêtes.
    if (++this.stamp === 0xffffffff) {
      this.marks.fill(0);
      this.stamp = 1;
    }
    return this.stamp;
  }

  /**
   * Ajoute à `out` les indices des colliders dont l'emprise XZ touche la
   * boîte [minX..maxX] × [minZ..maxZ] — sur-ensemble des intersections
   * exactes, sans doublon pour ce marqueur. Résultat non trié : trier par
   * index redonne l'ordre du tableau d'origine quand la phase étroite en
   * dépend (le snap le plus restrictif l'emporte dans Player.stepAxis).
   */
  query(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    stamp: number,
    out: number[],
  ): void {
    const cs = this.cellSize;
    const c0 = Math.floor(minX / cs);
    const c1 = Math.floor(maxX / cs);
    const r0 = Math.floor(minZ / cs);
    const r1 = Math.floor(maxZ / cs);
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const list = this.cells.get(ColliderGrid.key(col, row));
        if (!list) continue;
        for (const index of list) {
          if (this.marks[index] === stamp) continue;
          this.marks[index] = stamp;
          out.push(index);
        }
      }
    }
  }
}
