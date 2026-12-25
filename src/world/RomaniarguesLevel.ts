import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { computeBuildingShell, pointInPolygon, ShellMaterial } from './interiors';
import * as THREE from 'three/webgpu';
import { GameAssets, pbrMaterial } from './assets';
import { Level, LevelBounds, LevelPoint } from './Level';

interface XY {
  x: number;
  z: number;
}

interface BuildingRecord extends XY {
  id: number;
  kind: string;
  name: string;
  polygon: [number, number][];
  baseY: number;
  height: number;
}

interface RoadRecord {
  id: number;
  name: string;
  highway: string;
  width: number;
  points: [number, number][];
}

interface AreaRecord {
  id: number;
  kind: string;
  polygon: [number, number][];
}

interface LineRecord {
  id: number;
  kind: 'water' | 'barrier';
  points: [number, number][];
}

interface TreeRecord extends XY {
  y: number;
  scale: number;
  kind: string;
}

export interface RomaniarguesData {
  format: string;
  metadata: {
    name: string;
    sizeMeters: number;
    osmLicense: string;
    elevationLicense: string;
    notes: string;
  };
  terrain: {
    width: number;
    height: number;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    heights: number[];
  };
  buildings: BuildingRecord[];
  roads: RoadRecord[];
  areas: AreaRecord[];
  lines: LineRecord[];
  trees: TreeRecord[];
  playerStart: LevelPoint & { yaw: number };
  spawnPoints: LevelPoint[];
  pickupPoints: LevelPoint[];
  targetCenter: XY;
  targetRadius: number;
}

/** Charge uniquement la map demandée ; l’arène ne paie pas ce téléchargement. */
export async function loadRomaniarguesData(): Promise<RomaniarguesData> {
  const response = await fetch('/assets/maps/romaniargues.json');
  if (!response.ok) {
    throw new Error(`Impossible de charger Romaniargues (${response.status})`);
  }
  const data = (await response.json()) as RomaniarguesData;
  if (
    data.format !== 'romaniargues-prototype-v1' ||
    data.terrain.heights.length !== data.terrain.width * data.terrain.height ||
    data.buildings.length === 0
  ) {
    throw new Error('Fichier Romaniargues invalide ou incomplet');
  }
  return data;
}

/**
 * Prototype graybox de Romaniargues : géométrie OSM locale + MNT IGN.
 * Les bâtiments sont des volumes pleins (pas encore d’intérieur), et les
 * hauteurs non taguées dans OSM sont des estimations documentées.
 */
export class RomaniarguesLevel extends Level {
  private readonly data: RomaniarguesData;
  private terrainMesh: THREE.Mesh | null = null;
  /** MNT suréchantillonné + plates-formes de bâtiments (utilisé par le mesh
   *  rendu ET par getGroundHeight, pour rester identiques). */
  private heights: Float32Array = new Float32Array(0);
  private gridW = 0;
  private gridH = 0;
  /** Résolution cible du MNT : 25×25 sur 800 m donne des cellules de 33 m,
   *  inutilisable pour des intérieurs (tous les bâtiments seraient en pente). */
  private static readonly TERRAIN_RES = 129;
  private readonly start: LevelPoint;
  private readonly startYaw: number;
  private readonly spawns: LevelPoint[];
  private readonly pickups: LevelPoint[];
  private readonly mapBounds: LevelBounds;
  private readonly wallMaterial: THREE.MeshStandardMaterial;
  private readonly roofMaterial: THREE.MeshStandardMaterial;
  private readonly groundMaterial: THREE.MeshStandardMaterial;
  private readonly roadMaterial: THREE.MeshStandardMaterial;
  private readonly waterMaterial: THREE.MeshStandardMaterial;
  private readonly interiorMaterial: THREE.MeshStandardMaterial;
  private readonly floorMaterial: THREE.MeshStandardMaterial;
  private readonly frameMaterial: THREE.MeshStandardMaterial;
  private readonly furnitureMaterial: THREE.MeshStandardMaterial;
  private readonly lampMaterial: THREE.MeshStandardMaterial;
  /** Sols des bâtiments visitables (le joueur marche dessus, pas sur le MNT). */
  readonly interiorFloors: { polygon: [number, number][]; floorY: number; minX: number; maxX: number; minZ: number; maxZ: number }[] = [];
  /** Portes générées (tests, mobilier, futur audio). */
  readonly doors: { x: number; z: number; width: number; angle: number }[] = [];
  /** Points intérieurs libres pour le mobilier. */
  readonly interiorPoints: { x: number; z: number; y: number }[] = [];
  /** Nombre de bâtiments réellement visitables (debug et tests). */
  detailedBuildingCount = 0;

  constructor(scene: THREE.Scene, assets: GameAssets, data: RomaniarguesData) {
    super(scene, assets, false);
    this.data = data;
    this.start = { ...data.playerStart };
    this.startYaw = data.playerStart.yaw;
    this.spawns = data.spawnPoints.map((p) => ({ ...p }));
    this.pickups = data.pickupPoints.map((p) => ({ ...p }));
    this.mapBounds = {
      minX: data.terrain.minX,
      maxX: data.terrain.maxX,
      minZ: data.terrain.minZ,
      maxZ: data.terrain.maxZ,
    };
    this.wallMaterial = pbrMaterial(assets.wall, {
      color: 0xdccfb6,
      normalScale: 0.65,
      aoIntensity: 0.75,
    });
    this.roofMaterial = new THREE.MeshStandardMaterial({
      color: 0x4a443e,
      roughness: 0.92,
      metalness: 0.05,
      side: THREE.DoubleSide, // visible depuis l'intérieur comme depuis le ciel
    });
    this.groundMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.98,
      metalness: 0,
    });
    this.roadMaterial = new THREE.MeshStandardMaterial({
      color: 0x4b4640,
      roughness: 1,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      side: THREE.DoubleSide,
    });
    this.waterMaterial = new THREE.MeshStandardMaterial({
      color: 0x274b5a,
      roughness: 0.35,
      metalness: 0.1,
      transparent: true,
      opacity: 0.82,
      side: THREE.DoubleSide,
    });

    this.interiorMaterial = new THREE.MeshStandardMaterial({ color: 0xd2cabb, roughness: 0.95, metalness: 0, side: THREE.DoubleSide });
    this.floorMaterial = new THREE.MeshStandardMaterial({ color: 0x6d5a41, roughness: 0.88, metalness: 0.02, side: THREE.DoubleSide });
    this.frameMaterial = new THREE.MeshStandardMaterial({ color: 0x4a4238, roughness: 0.8, metalness: 0.1 });
    this.furnitureMaterial = new THREE.MeshStandardMaterial({ color: 0x7d5f3f, roughness: 0.85, metalness: 0.03 });
    this.lampMaterial = new THREE.MeshStandardMaterial({
      color: 0x2a2620,
      emissive: 0xffdf9e,
      emissiveIntensity: 1.6,
      roughness: 0.4,
    });

    this.prepareTerrain();
    this.start.y = this.getGroundHeight(this.start.x, this.start.z);
    this.buildTerrain();
    this.buildRoads();
    this.buildBuildings();
    this.buildLines();
    this.buildTrees();
    this.buildBoundaryColliders();
    this.buildMapLights(scene);
  }

  override get mapId(): string {
    return 'romaniargues';
  }

  override get hasTerrain(): boolean {
    return true;
  }

  override get displayName(): string {
    return 'Romaniargues — Cantal';
  }

  override get playerStart(): LevelPoint {
    return { ...this.start };
  }

  override get playerYaw(): number {
    return this.startYaw;
  }

  override get spawnPoints(): readonly LevelPoint[] {
    return this.spawns;
  }

  override get pickupPoints(): readonly LevelPoint[] {
    return this.pickups;
  }

  override get targetCenter(): LevelPoint {
    const { x, z } = this.data.targetCenter;
    return { x, z, y: this.getGroundHeight(x, z) };
  }

  override get targetRadius(): number {
    return this.data.targetRadius;
  }

  override get bounds(): LevelBounds {
    return { ...this.mapBounds };
  }

  get buildingCount(): number {
    return this.data.buildings.length;
  }

  /**
   * Hauteur exactement identique aux deux triangles rendus par cellule.
   * Le clamp est uniquement une sécurité pour les sondes hors map ; les
   * colliders de limite empêchent les acteurs d'atteindre ces coordonnées.
   */
  override getGroundHeight(x: number, z: number): number {
    const terrain = this.terrainHeight(x, z);
    const floor = this.floorAt(x, z);
    // Dans un bâtiment visitable on marche sur son plancher (jamais en dessous)
    return floor !== null ? Math.max(terrain, floor) : terrain;
  }

  /** Hauteur du plancher intérieur sous (x, z), ou null. */
  private floorAt(x: number, z: number): number | null {
    for (const floor of this.interiorFloors) {
      if (x < floor.minX || x > floor.maxX || z < floor.minZ || z > floor.maxZ) continue;
      if (pointInPolygon(x, z, floor.polygon)) return floor.floorY;
    }
    return null;
  }

  /** Hauteur du MNT seul (triangulation identique au mesh rendu). */
  private terrainHeight(x: number, z: number): number {
    const t = this.data.terrain;
    const width = this.gridW;
    const height = this.gridH;
    const gx = (THREE.MathUtils.clamp(x, t.minX, t.maxX) - t.minX) /
      (t.maxX - t.minX) * (width - 1);
    const gz = (THREE.MathUtils.clamp(z, t.minZ, t.maxZ) - t.minZ) /
      (t.maxZ - t.minZ) * (height - 1);
    const x0 = Math.floor(gx);
    const z0 = Math.floor(gz);
    const x1 = Math.min(x0 + 1, width - 1);
    const z1 = Math.min(z0 + 1, height - 1);
    const tx = gx - x0;
    const tz = gz - z0;
    const h = (ix: number, iz: number) => this.heights[iz * width + ix];
    const h00 = h(x0, z0);
    const h10 = h(x1, z0);
    const h01 = h(x0, z1);
    const h11 = h(x1, z1);
    // Triangles (a,c,b) puis (b,c,d), dans le même ordre que buildTerrain.
    if (tx + tz <= 1) {
      return h00 + (h10 - h00) * tx + (h01 - h00) * tz;
    }
    const u = 1 - tx;
    const v = 1 - tz;
    return h11 + (h01 - h11) * u + (h10 - h11) * v;
  }

  /** Raycast de vérification : hauteur réellement rendue sous (x, z). */
  getRenderedGroundHeight(x: number, z: number): number | null {
    if (!this.terrainMesh) return null;
    this.terrainMesh.updateMatrixWorld(true);
    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(x, 1000, z),
      new THREE.Vector3(0, -1, 0),
      0,
      2000,
    );
    const hit = raycaster.intersectObject(this.terrainMesh, false)[0];
    return hit ? hit.point.y : null;
  }

  override isSpawnable(x: number, z: number): boolean {
    const b = this.mapBounds;
    if (x < b.minX + 3 || x > b.maxX - 3 || z < b.minZ + 3 || z > b.maxZ - 3) return false;
    const groundY = this.getGroundHeight(x, z);
    const nearbyHeights = [
      groundY,
      this.getGroundHeight(x + 1, z), this.getGroundHeight(x - 1, z),
      this.getGroundHeight(x, z + 1), this.getGroundHeight(x, z - 1),
    ];
    if (Math.max(...nearbyHeights) - Math.min(...nearbyHeights) > 3) return false;
    // Les grands colliders sont les limites invisibles ; les autres sont
    // les bâtiments, barrières et troncs. La marge laisse le rayon zombie.
    return !this.colliders.some((c) => {
      if (c.max.y - c.min.y > 100) return false;
      return (
        x > c.min.x - 0.8 && x < c.max.x + 0.8 &&
        z > c.min.z - 0.8 && z < c.max.z + 0.8 &&
        c.max.y > groundY + 0.15 && c.min.y < groundY + 1.8
      );
    });
  }

  /**
   * Suréchantillonne le MNT source (bilinéaire) puis incruste une plate-forme
   * plane par bâtiment : c'est ce qui rend les intérieurs praticables (sol
   * plat, porte sans marche) et le relief plus lisible.
   */
  private prepareTerrain(): void {
    const t = this.data.terrain;
    const res = RomaniarguesLevel.TERRAIN_RES;
    const w = res;
    const h = res;
    const heights = new Float32Array(w * h);
    const sampleSource = (x: number, z: number): number => {
      const gx = THREE.MathUtils.clamp((x - t.minX) / (t.maxX - t.minX), 0, 1) * (t.width - 1);
      const gz = THREE.MathUtils.clamp((z - t.minZ) / (t.maxZ - t.minZ), 0, 1) * (t.height - 1);
      const x0 = Math.floor(gx);
      const z0 = Math.floor(gz);
      const x1 = Math.min(x0 + 1, t.width - 1);
      const z1 = Math.min(z0 + 1, t.height - 1);
      const tx = gx - x0;
      const tz = gz - z0;
      const at = (ix: number, iz: number) => t.heights[iz * t.width + ix];
      const h00 = at(x0, z0);
      const h10 = at(x1, z0);
      const h01 = at(x0, z1);
      const h11 = at(x1, z1);
      return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
    };
    for (let row = 0; row < h; row++) {
      const z = t.minZ + ((t.maxZ - t.minZ) * row) / (h - 1);
      for (let col = 0; col < w; col++) {
        const x = t.minX + ((t.maxX - t.minX) * col) / (w - 1);
        heights[row * w + col] = sampleSource(x, z);
      }
    }

    // Plates-formes : un niveau constant par bâtiment, étendu de 2,5 m.
    const cellX = (t.maxX - t.minX) / (w - 1);
    const cellZ = (t.maxZ - t.minZ) / (h - 1);
    for (const building of this.data.buildings) {
      const polygon = building.polygon;
      let area = 0;
      for (let i = 0; i < polygon.length - 1; i++) {
        area += polygon[i][0] * polygon[i + 1][1] - polygon[i + 1][0] * polygon[i][1];
      }
      area = Math.abs(area / 2);
      if (area < 18) continue;
      const padY = polygon.reduce((sum, [x, z]) => sum + sampleSource(x, z), 0) / polygon.length;
      // Marge >= une cellule de la grille : tous les sommets sous le bâtiment
      // et autour sont à padY, donc le mesh rendu y est exactement plat (et
      // getGroundHeight reste identique aux triangles rendus).
      const margin = Math.max(3, cellX * 1.25, cellZ * 1.25);
      const scale = 1 + margin / Math.max(1, Math.sqrt(area));
      const expanded = polygon.map(([x, z]) => [
        building.x + (x - building.x) * scale,
        building.z + (z - building.z) * scale,
      ]) as [number, number][];
      const minX = Math.min(...expanded.map((p) => p[0]));
      const maxX = Math.max(...expanded.map((p) => p[0]));
      const minZ = Math.min(...expanded.map((p) => p[1]));
      const maxZ = Math.max(...expanded.map((p) => p[1]));
      let touched = 0;
      for (let row = 0; row < h; row++) {
        const z = t.minZ + cellZ * row;
        if (z < minZ || z > maxZ) continue;
        for (let col = 0; col < w; col++) {
          const x = t.minX + cellX * col;
          if (x < minX || x > maxX) continue;
          if (pointInPolygon(x, z, expanded)) {
            heights[row * w + col] = padY;
            touched += 1;
          }
        }
      }
      if (touched === 0) {
        // Garantit au moins un sommet à niveau pour les petites emprises
        const col = Math.round((building.x - t.minX) / cellX);
        const row = Math.round((building.z - t.minZ) / cellZ);
        if (col >= 0 && col < w && row >= 0 && row < h) heights[row * w + col] = padY;
      }
    }

    this.heights = heights;
    this.gridW = w;
    this.gridH = h;
  }

  private buildTerrain(): void {
    const t = this.data.terrain;
    const width = this.gridW;
    const height = this.gridH;
    const heights = this.heights;
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const color = new THREE.Color();

    for (let row = 0; row < height; row++) {
      const z = t.minZ + (t.maxZ - t.minZ) * row / (height - 1);
      for (let col = 0; col < width; col++) {
        const x = t.minX + (t.maxX - t.minX) * col / (width - 1);
        const y = heights[row * width + col];
        positions.push(x, y, z);
        this.groundColor(x, z, y, color);
        colors.push(color.r, color.g, color.b);
      }
    }
    for (let row = 0; row < height - 1; row++) {
      for (let col = 0; col < width - 1; col++) {
        const a = row * width + col;
        const b = a + 1;
        const c = a + width;
        const d = c + 1;
        // Winding vue du dessus (+Y).
        indices.push(a, c, b, b, c, d);
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, this.groundMaterial);
    mesh.receiveShadow = true;
    mesh.userData.mapPart = 'terrain';
    this.terrainMesh = mesh;
    this.group.add(mesh);
    this.shootables.push(mesh);
  }

  private groundColor(x: number, z: number, y: number, target: THREE.Color): void {
    let hex = 0x3f552f; // prairie
    for (const area of this.data.areas) {
      if (!pointInPolygon(x, z, area.polygon)) continue;
      if (area.kind === 'farmland' || area.kind === 'meadow') hex = 0x625b38;
      else if (area.kind === 'forest' || area.kind === 'wood') hex = 0x233c29;
      else if (area.kind === 'scrub') hex = 0x3e5032;
      else if (area.kind === 'farmyard') hex = 0x5d5342;
      break;
    }
    target.setHex(hex);
    // Variation déterministe légère, sans texture externe.
    const variation = 0.94 + 0.06 * Math.sin(x * 0.09 + z * 0.07) + Math.min(y, 40) * 0.0005;
    target.multiplyScalar(variation);
  }

  private buildRoads(): void {
    const positions: number[] = [];
    const indices: number[] = [];
    for (const road of this.data.roads) {
      for (let i = 0; i < road.points.length - 1; i++) {
        const a = road.points[i];
        const b = road.points[i + 1];
        this.addRibbonSegment(positions, indices, a, b, road.width, 0.07);
      }
    }
    if (positions.length === 0) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, this.roadMaterial);
    mesh.receiveShadow = true;
    mesh.userData.mapPart = 'roads';
    this.group.add(mesh);
  }

  private buildBuildings(): void {
    const buckets: Record<ShellMaterial, THREE.BufferGeometry[]> = {
      facade: [],
      interior: [],
      floor: [],
      roof: [],
      frame: [],
      furniture: [],
      lamp: [],
    };
    for (const building of this.data.buildings) {
      // Sur une pente, le volume descend jusqu'au point bas de l'emprise :
      // il ne flotte pas au-dessus du MNT et son collider reste continu.
      const groundValues = building.polygon.map(([x, z]) => this.terrainHeight(x, z));
      groundValues.push(this.terrainHeight(building.x, building.z));
      const minGround = Math.min(...groundValues);
      const maxGround = Math.max(...groundValues);
      const variation = maxGround - minGround;

      // Intérieur visitable : le plancher est calé sur le terrain **au niveau
      // de la porte** (pas de marche à franchir), et les murs montent au-dessus
      // du point haut de l'emprise pour ne jamais être enterrés. La pente à
      // l'intérieur est gérée par getGroundHeight (max terrain / plancher).
      const provisional = computeBuildingShell(building, {
        floorY: maxGround + 0.02,
        foundationY: minGround,
        doorReference: this.start,
      });
      let shell = provisional;
      if (provisional.floor && provisional.doors.length > 0) {
        const door = provisional.doors[0];
        const doorGround = this.terrainHeight(door.x, door.z);
        shell = computeBuildingShell(building, {
          floorY: doorGround + 0.02,
          foundationY: minGround,
          doorReference: this.start,
          minWallTop: maxGround + 2.3,
        });
      }

      if (shell && shell.floor) {
        this.detailedBuildingCount += 1;
        for (const key of Object.keys(buckets) as ShellMaterial[]) {
          buckets[key].push(...shell.geometries[key]);
        }
        this.colliders.push(...shell.colliders);
        this.interiorFloors.push(shell.floor);
        this.doors.push(...shell.doors);
        this.interiorPoints.push(...shell.interiorPoints);
        continue;
      }

      // Repli : volume plein historique (petite surface ou forte pente)
      const mesh = this.makeBuilding(building, variation);
      mesh.position.set(building.x, minGround, building.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.buildingId = building.id;
      this.group.add(mesh);
      this.shootables.push(mesh);
      mesh.updateMatrixWorld(true);
      this.colliders.push(new THREE.Box3().setFromObject(mesh));
    }

    // Fusion par matériau : toute la map tient en quelques draw calls.
    const materials: Record<ShellMaterial, THREE.Material> = {
      facade: this.wallMaterial,
      interior: this.interiorMaterial,
      floor: this.floorMaterial,
      roof: this.roofMaterial,
      frame: this.frameMaterial,
      furniture: this.furnitureMaterial,
      lamp: this.lampMaterial,
    };
    for (const key of Object.keys(buckets) as ShellMaterial[]) {
      const geometries = buckets[key];
      if (geometries.length === 0) continue;
      const merged = mergeGeometries(geometries, false);
      for (const geometry of geometries) geometry.dispose();
      if (!merged) continue;
      const mesh = new THREE.Mesh(merged, materials[key]);
      mesh.castShadow = key === 'facade' || key === 'roof';
      mesh.receiveShadow = true;
      mesh.name = `batiments-${key}`;
      this.group.add(mesh);
      this.shootables.push(mesh);
    }
  }

  private makeBuilding(building: BuildingRecord, foundation = 0): THREE.Mesh {
    const points = building.polygon.slice();
    if (points.length > 1 && points[0][0] === points[points.length - 1][0] && points[0][1] === points[points.length - 1][1]) {
      points.pop();
    }
    try {
      if (points.length < 3) throw new Error('polygone insuffisant');
      const shape = new THREE.Shape();
      points.forEach(([x, z], index) => {
        // ExtrudeGeometry est en XY ; après rotation, -Y devient +Z.
        const px = x - building.x;
        const py = -(z - building.z);
        if (index === 0) shape.moveTo(px, py);
        else shape.lineTo(px, py);
      });
      shape.closePath();
      const geometry = new THREE.ExtrudeGeometry(shape, {
        depth: building.height + foundation,
        steps: 1,
        bevelEnabled: false,
      });
      geometry.rotateX(-Math.PI / 2);
      geometry.computeVertexNormals();
      // ExtrudeGeometry :faces du toit en matériau 0, murs en matériau 1.
      return new THREE.Mesh(geometry, [this.roofMaterial, this.wallMaterial]);
    } catch {
      // Filet de sécurité pour un polygone OSM invalide : volume AABB.
      const xs = points.map((p) => p[0]);
      const zs = points.map((p) => p[1]);
      const width = Math.max(1, Math.max(...xs) - Math.min(...xs));
      const depth = Math.max(1, Math.max(...zs) - Math.min(...zs));
      const geometry = new THREE.BoxGeometry(width, building.height + foundation, depth);
      // BoxGeometry est centré ; ExtrudeGeometry part de y = 0.
      geometry.translate(0, (building.height + foundation) / 2, 0);
      return new THREE.Mesh(geometry, this.wallMaterial);
    }
  }

  private buildLines(): void {
    const waterPositions: number[] = [];
    const waterIndices: number[] = [];
    for (const line of this.data.lines) {
      if (line.kind === 'water') {
        for (let i = 0; i < line.points.length - 1; i++) {
          this.addRibbonSegment(waterPositions, waterIndices, line.points[i], line.points[i + 1], 1.4, 0.1);
        }
        continue;
      }
      for (let i = 0; i < line.points.length - 1; i++) {
        this.addBarrierSegment(line.points[i], line.points[i + 1]);
      }
    }
    if (waterPositions.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(waterPositions, 3));
      geometry.setIndex(waterIndices);
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, this.waterMaterial);
      mesh.userData.mapPart = 'water';
      this.group.add(mesh);
    }
  }

  private addRibbonSegment(
    positions: number[],
    indices: number[],
    a: [number, number],
    b: [number, number],
    width: number,
    lift: number,
  ): void {
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const length = Math.hypot(dx, dz);
    if (length < 0.01) return;
    if (length > 8) {
      // Suivre le MNT au lieu de faire pont entre deux sommets éloignés.
      const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      this.addRibbonSegment(positions, indices, a, mid, width, lift);
      this.addRibbonSegment(positions, indices, mid, b, width, lift);
      return;
    }
    const px = -dz / length * width / 2;
    const pz = dx / length * width / 2;
    const base = positions.length / 3;
    const vertices: [number, number][] = [
      [a[0] + px, a[1] + pz],
      [a[0] - px, a[1] - pz],
      [b[0] + px, b[1] + pz],
      [b[0] - px, b[1] - pz],
    ];
    for (const [x, z] of vertices) positions.push(x, this.getGroundHeight(x, z) + lift, z);
    indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
  }

  private addBarrierSegment(a: [number, number], b: [number, number]): void {
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const length = Math.hypot(dx, dz);
    if (length < 0.2) return;
    const height = 1.05;
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(length, height, 0.28),
      this.wallMaterial,
    );
    const x = (a[0] + b[0]) / 2;
    const z = (a[1] + b[1]) / 2;
    mesh.position.set(x, this.getGroundHeight(x, z) + height / 2, z);
    mesh.rotation.y = -Math.atan2(dz, dx);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.shootables.push(mesh);
    mesh.updateMatrixWorld(true);
    this.colliders.push(new THREE.Box3().setFromObject(mesh));
  }

  private buildTrees(): void {
    const trees = this.data.trees;
    if (trees.length === 0) return;
    const trunkGeometry = new THREE.CylinderGeometry(0.18, 0.28, 2.4, 6);
    const crownGeometry = new THREE.ConeGeometry(1.35, 3.8, 7);
    const trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x44372b, roughness: 1 });
    const crownMaterial = new THREE.MeshStandardMaterial({ color: 0x2f4b35, roughness: 1 });
    const trunks = new THREE.InstancedMesh(trunkGeometry, trunkMaterial, trees.length);
    const crowns = new THREE.InstancedMesh(crownGeometry, crownMaterial, trees.length);
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    trees.forEach((tree, index) => {
      const s = tree.scale;
      const groundY = this.getGroundHeight(tree.x, tree.z);
      position.set(tree.x, groundY + 1.2 * s, tree.z);
      scale.set(s, s, s);
      matrix.compose(position, quaternion, scale);
      trunks.setMatrixAt(index, matrix);
      position.set(tree.x, groundY + 3.5 * s, tree.z);
      matrix.compose(position, quaternion, scale);
      crowns.setMatrixAt(index, matrix);
      this.colliders.push(new THREE.Box3(
        new THREE.Vector3(tree.x - 0.24 * s, groundY, tree.z - 0.24 * s),
        new THREE.Vector3(tree.x + 0.24 * s, groundY + 2.4 * s, tree.z + 0.24 * s),
      ));
    });
    trunks.castShadow = true;
    crowns.castShadow = true;
    trunks.receiveShadow = true;
    crowns.receiveShadow = true;
    this.group.add(trunks, crowns);
    this.shootables.push(trunks, crowns);
  }

  private buildBoundaryColliders(): void {
    const b = this.mapBounds;
    const thickness = 2;
    const minY = -1000;
    const maxY = 1000;
    const add = (minX: number, maxX: number, minZ: number, maxZ: number) => {
      this.colliders.push(new THREE.Box3(
        new THREE.Vector3(minX, minY, minZ),
        new THREE.Vector3(maxX, maxY, maxZ),
      ));
    };
    add(b.minX - thickness, b.minX, b.minZ - thickness, b.maxZ + thickness);
    add(b.maxX, b.maxX + thickness, b.minZ - thickness, b.maxZ + thickness);
    add(b.minX - thickness, b.maxX + thickness, b.minZ - thickness, b.minZ);
    add(b.minX - thickness, b.maxX + thickness, b.maxZ, b.maxZ + thickness);
  }

  private buildMapLights(scene: THREE.Scene): void {
    const sun = new THREE.DirectionalLight(0xfff1dd, 1.45);
    sun.position.set(140, 220, 100);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -430;
    sun.shadow.camera.right = 430;
    sun.shadow.camera.top = 430;
    sun.shadow.camera.bottom = -430;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 650;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.04;
    scene.add(sun);
    scene.add(sun.target);
    scene.add(new THREE.HemisphereLight(0xbfd4ff, 0x35402d, 0.65));
  }
}
