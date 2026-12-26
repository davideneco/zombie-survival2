import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { computeBuildingShell, pointInPolygon, ShellMaterial } from './interiors';
import * as THREE from 'three/webgpu';
import { GameAssets, pbrMaterial } from './assets';
import { Level, LevelAmbience, LevelBounds, LevelPoint } from './Level';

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

/** Buckets de fusion du bâti + un matériau dédié au détail des rues. */
type DetailMaterial = ShellMaterial | 'street';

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
  /** Pierres des cairns et peinture de marquage au sol (détail des rues). */
  private readonly streetMaterial: THREE.MeshStandardMaterial;
  /** Sols des bâtiments visitables (le joueur marche dessus, pas sur le MNT). */
  readonly interiorFloors: { polygon: [number, number][]; floorY: number; minX: number; maxX: number; minZ: number; maxZ: number }[] = [];
  /** Portes générées (tests, mobilier, futur audio). */
  readonly doors: { x: number; z: number; width: number; angle: number }[] = [];
  /** Points intérieurs libres pour le mobilier. */
  readonly interiorPoints: { x: number; z: number; y: number }[] = [];
  /** Nombre de bâtiments réellement visitables (debug et tests). */
  detailedBuildingCount = 0;

  /** Ambiance propre à Romaniargues (grand espace ouvert, exposition et
   *  HDRI plus basses que l'arène) — pilotée par le cycle jour/nuit. */
  override readonly ambience: LevelAmbience = {
    exposureDay: 0.82,
    exposureNight: 0.3,
    envDay: 0.65,
    envNight: 0.08,
    backgroundNight: 0.1,
    sunDay: { intensity: 1.45, color: new THREE.Color(0xfff1dd) },
    sunNight: { intensity: 0.1, color: new THREE.Color(0x8fa8ff) },
    hemiDay: 0.65,
    hemiNight: 0.1,
    fogDay: { color: new THREE.Color(0xa9b8c6), near: 140, far: 650 },
    fogNight: { color: new THREE.Color(0x0b1018), near: 50, far: 260 },
  };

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
    this.streetMaterial = new THREE.MeshStandardMaterial({ color: 0xa39d90, roughness: 0.95, metalness: 0.02 });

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
    const buckets: Record<DetailMaterial, THREE.BufferGeometry[]> = {
      facade: [],
      interior: [],
      floor: [],
      roof: [],
      frame: [],
      furniture: [],
      lamp: [],
      street: [],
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
        for (const key of Object.keys(shell.geometries) as ShellMaterial[]) {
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

    // Détail des rues : mobilier urbain dans les mêmes buckets, fusionné
    // avec le bâti (un seul draw call de plus, pour le matériau `street`).
    this.buildStreetDetail(buckets);

    // Fusion par matériau : toute la map tient en quelques draw calls.
    const materials: Record<DetailMaterial, THREE.Material> = {
      facade: this.wallMaterial,
      interior: this.interiorMaterial,
      floor: this.floorMaterial,
      roof: this.roofMaterial,
      frame: this.frameMaterial,
      furniture: this.furnitureMaterial,
      lamp: this.lampMaterial,
      street: this.streetMaterial,
    };
    for (const key of Object.keys(buckets) as DetailMaterial[]) {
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

  /**
   * Détail des rues (phase 6) : mobilier urbain procédural **déterministe**
   * (hash à graine fixe, aucun Math.random), fusionné dans les buckets du
   * bâti — un seul draw call supplémentaire (matériau `street`).
   *
   * Placement guidé par les données OSM (routes, bâtiments) et les portes
   * générées : poteaux et clôtures le long des routes, bancs, boîtes aux
   * lettres, tas de bois et tonneaux autour des bâtiments, cairns dans les
   * champs, plaques d'égout et marquage au sol sur les chaussées.
   *
   * Colliders uniquement pour ce qui bloque vraiment (poteaux, barrières
   * pleines, bancs, tonneaux, tas de bois) ; jamais dans l'axe d'une porte,
   * sur la chaussée, ni près du départ/des spawns/des pickups — la
   * navigation A* et le franchissement des portes restent libres. Le
   * marquage au sol n'a aucun collider.
   */
  private buildStreetDetail(buckets: Record<DetailMaterial, THREE.BufferGeometry[]>): void {
    let h = 0;
    const rnd = (): number => {
      const x = Math.sin(h * 127.1 + 311.7) * 43758.5453;
      h += 1;
      return x - Math.floor(x);
    };

    // --- Helpers géométriques ------------------------------------------------
    const distToSegment = (px: number, pz: number, ax: number, az: number, bx: number, bz: number): number => {
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz;
      const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2)) : 0;
      return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
    };

    // AABB des emprises pour rejeter vite avant le test point-dans-polygone.
    const buildingBoxes = this.data.buildings.map((b) => {
      const xs = b.polygon.map((p) => p[0]);
      const zs = b.polygon.map((p) => p[1]);
      return {
        polygon: b.polygon,
        minX: Math.min(...xs) - 1.5,
        maxX: Math.max(...xs) + 1.5,
        minZ: Math.min(...zs) - 1.5,
        maxZ: Math.max(...zs) + 1.5,
      };
    });
    const insideBuilding = (x: number, z: number, margin: number): boolean => {
      for (const box of buildingBoxes) {
        if (x < box.minX - margin || x > box.maxX + margin || z < box.minZ - margin || z > box.maxZ + margin) continue;
        if (pointInPolygon(x, z, box.polygon)) return true;
        if (
          margin > 0 &&
          (pointInPolygon(x + margin, z, box.polygon) ||
            pointInPolygon(x - margin, z, box.polygon) ||
            pointInPolygon(x, z + margin, box.polygon) ||
            pointInPolygon(x, z - margin, box.polygon))
        ) {
          return true;
        }
      }
      return false;
    };

    /** Distance au bord de chaussée le plus proche (négatif = sur la route). */
    const roadClearance = (x: number, z: number): number => {
      let best = Infinity;
      for (const road of this.data.roads) {
        const half = road.width / 2;
        const pts = road.points;
        for (let i = 0; i < pts.length - 1; i++) {
          const d = distToSegment(x, z, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) - half;
          if (d < best) best = d;
        }
      }
      return best;
    };
    const waterClearance = (x: number, z: number): number => {
      let best = Infinity;
      for (const line of this.data.lines) {
        if (line.kind !== 'water') continue;
        const pts = line.points;
        for (let i = 0; i < pts.length - 1; i++) {
          const d = distToSegment(x, z, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
          if (d < best) best = d;
        }
      }
      return best;
    };

    // Repère de chaque porte : normale sortante (ox, oz) et direction du mur
    // (sx, sz). La sortante est celle dont le point déporté est dehors.
    const doorFrames = this.doors.map((door) => {
      const sx = Math.cos(door.angle);
      const sz = -Math.sin(door.angle);
      let ox = -sz;
      let oz = sx;
      if (insideBuilding(door.x + ox * 0.8, door.z + oz * 0.8, 0)) {
        ox = -ox;
        oz = -oz;
      }
      return { x: door.x, z: door.z, ox, oz, sx, sz, width: door.width };
    });

    // --- Validation de placement ----------------------------------------------
    interface Rule {
      collider: boolean;
      roadMargin: number;
      doorDist: number;
      doorAxis: number;
      spacing: number;
      slope: number;
    }
    const COLLIDER_RULE: Rule = { collider: true, roadMargin: 0.25, doorDist: 3.2, doorAxis: 1.9, spacing: 1.6, slope: 0.45 };
    const placed: { x: number; z: number }[] = [];
    const interestPoints = [this.start, ...this.spawns, ...this.pickups];
    /** Valide la position et renvoie le Y de pose (point bas), ou null. */
    const canPlace = (x: number, z: number, rule: Rule): number | null => {
      const b = this.mapBounds;
      if (x < b.minX + 2 || x > b.maxX - 2 || z < b.minZ + 2 || z > b.maxZ - 2) return null;
      if (insideBuilding(x, z, 0.6)) return null;
      if (roadClearance(x, z) < rule.roadMargin) return null;
      if (waterClearance(x, z) < 1.2) return null;
      for (const d of doorFrames) {
        const dx = x - d.x;
        const dz = z - d.z;
        if (Math.hypot(dx, dz) < rule.doorDist) return null;
        // Couloir de porte : devant l'ouverture (< 9 m), l'axe reste libre.
        const along = dx * d.ox + dz * d.oz;
        const perp = Math.abs(dx * d.sx + dz * d.sz);
        if (along > -1.5 && along < 9 && perp < rule.doorAxis) return null;
      }
      const pointDist = rule.collider ? 2.5 : 1.2;
      for (const p of interestPoints) {
        if (Math.hypot(x - p.x, z - p.z) < pointDist) return null;
      }
      if (rule.collider) {
        for (const t of this.data.trees) {
          if (Math.hypot(x - t.x, z - t.z) < 0.9) return null;
        }
      }
      for (const p of placed) {
        if (Math.hypot(x - p.x, z - p.z) < rule.spacing) return null;
      }
      const g0 = this.getGroundHeight(x, z);
      let min = g0;
      let max = g0;
      for (const [ox, oz] of [
        [0.5, 0],
        [-0.5, 0],
        [0, 0.5],
        [0, -0.5],
      ] as const) {
        const g = this.getGroundHeight(x + ox, z + oz);
        if (g < min) min = g;
        if (g > max) max = g;
      }
      if (max - min > rule.slope) return null;
      placed.push({ x, z });
      return min;
    };

    // --- Helpers de géométrie (indexées, attributs identiques aux buckets) ----
    const pushGeometry = (material: DetailMaterial, geometry: THREE.BufferGeometry, collide: boolean): void => {
      buckets[material].push(geometry);
      if (collide) {
        this.colliders.push(
          new THREE.Box3().setFromBufferAttribute(geometry.getAttribute('position') as THREE.BufferAttribute),
        );
      }
    };
    const pushBox = (
      material: DetailMaterial,
      w: number,
      height: number,
      d: number,
      cx: number,
      cy: number,
      cz: number,
      angle: number,
      collide: boolean,
    ): void => {
      const geometry = new THREE.BoxGeometry(w, height, d);
      if (angle !== 0) geometry.rotateY(angle);
      geometry.translate(cx, cy + height / 2, cz);
      pushGeometry(material, geometry, collide);
    };
    const pushCylinder = (
      material: DetailMaterial,
      radius: number,
      height: number,
      segments: number,
      cx: number,
      cy: number,
      cz: number,
      collide: boolean,
    ): void => {
      const geometry = new THREE.CylinderGeometry(radius, radius, height, segments);
      geometry.translate(cx, cy + height / 2, cz);
      pushGeometry(material, geometry, collide);
    };
    /** Collider seul (boîte orientée → AABB), sans géométrie rendue. */
    const pushCollider = (w: number, height: number, d: number, cx: number, cy: number, cz: number, angle: number): void => {
      const geometry = new THREE.BoxGeometry(w, height, d);
      if (angle !== 0) geometry.rotateY(angle);
      geometry.translate(cx, cy + height / 2, cz);
      this.colliders.push(
        new THREE.Box3().setFromBufferAttribute(geometry.getAttribute('position') as THREE.BufferAttribute),
      );
      geometry.dispose();
    };

    // --- Échantillonnage des polylignes de route -------------------------------
    const roadPaths = this.data.roads
      .filter((road) => road.points.length >= 2)
      .map((road) => {
        const cum: number[] = [0];
        for (let i = 0; i < road.points.length - 1; i++) {
          const a = road.points[i];
          const b = road.points[i + 1];
          cum.push(cum[i] + Math.hypot(b[0] - a[0], b[1] - a[1]));
        }
        return { road, cum, total: cum[cum.length - 1] };
      });
    const sampleRoad = (path: (typeof roadPaths)[number], s: number) => {
      const pts = path.road.points;
      const clamped = Math.max(0, Math.min(s, path.total - 0.01));
      let i = 0;
      while (i < path.cum.length - 2 && path.cum[i + 1] <= clamped) i++;
      const a = pts[i];
      const b = pts[i + 1];
      const segLen = Math.max(1e-6, path.cum[i + 1] - path.cum[i]);
      const t = (clamped - path.cum[i]) / segLen;
      return {
        x: a[0] + (b[0] - a[0]) * t,
        z: a[1] + (b[1] - a[1]) * t,
        dx: (b[0] - a[0]) / segLen,
        dz: (b[1] - a[1]) / segLen,
      };
    };

    // --- 1) Poteaux le long des routes (hors chemins de terre) -----------------
    let poles = 0;
    for (const path of roadPaths) {
      if (path.road.highway === 'track' || poles >= 150) continue;
      let side = rnd() > 0.5 ? 1 : -1;
      for (let s = rnd() * 18; s < path.total - 2 && poles < 150; s += 18) {
        const p = sampleRoad(path, s);
        const off = path.road.width / 2 + 1.15;
        const x = p.x + -p.dz * side * off;
        const z = p.z + p.dx * side * off;
        side = -side;
        const y = canPlace(x, z, COLLIDER_RULE);
        if (y === null) continue;
        pushCylinder('frame', 0.1, 4.2, 6, x, y - 0.05, z, true);
        if (rnd() > 0.55) {
          // Traverse perpendiculaire à la route, sans collider.
          pushBox('frame', 1.1, 0.08, 0.08, x, y + 3.9, z, Math.atan2(-p.dx, -p.dz), false);
        }
        poles += 1;
      }
    }

    // --- 2) Clôtures basses pleines le long des chemins de terre ---------------
    let fenceSegments = 0;
    for (const path of roadPaths) {
      if (path.road.highway !== 'track' || path.total < 12) continue;
      const runs = 2 + (rnd() > 0.5 ? 1 : 0);
      for (let r = 0; r < runs && fenceSegments < 140; r++) {
        const startS = 4 + rnd() * Math.max(1, path.total - 16);
        const count = 3 + Math.floor(rnd() * 3);
        const side = rnd() > 0.5 ? 1 : -1;
        for (let k = 0; k < count && fenceSegments < 140; k++) {
          const p = sampleRoad(path, startS + k * 2.25);
          const off = path.road.width / 2 + 0.75;
          const x = p.x + -p.dz * side * off;
          const z = p.z + p.dx * side * off;
          const y = canPlace(x, z, COLLIDER_RULE);
          if (y === null) continue;
          const angle = Math.atan2(-p.dz, p.dx); // X aligné sur la route
          const ex = Math.cos(angle);
          const ez = -Math.sin(angle);
          // Panneau plein + deux poteaux (clôture rurale en planches).
          pushBox('frame', 2.0, 0.82, 0.05, x, y + 0.14, z, angle, false);
          pushBox('frame', 0.09, 1.0, 0.09, x - ex * 0.95, y - 0.05, z - ez * 0.95, angle, false);
          pushBox('frame', 0.09, 1.0, 0.09, x + ex * 0.95, y - 0.05, z + ez * 0.95, angle, false);
          pushCollider(2.0, 1.0, 0.14, x, y - 0.05, z, angle);
          fenceSegments += 1;
        }
      }
    }

    // --- 3) Bancs près des portes (à côté, jamais dans l'axe) ------------------
    // Plusieurs configurations essayées par porte : côté, distance, recul.
    let benches = 0;
    for (const d of doorFrames) {
      if (benches >= 40) break;
      if (rnd() < 0.35) continue;
      const sideSign = rnd() > 0.5 ? 1 : -1;
      const outBase = 3.0 + rnd() * 1.6;
      const sideBase = 2.3 + rnd() * 1.2;
      let placedBench = false;
      for (const sideMul of [1, -1]) {
        if (placedBench) break;
        for (const outAdd of [0, 1.6]) {
          if (placedBench) break;
          const outDist = outBase + outAdd;
          const sideDist = sideBase * sideSign * sideMul;
          const x = d.x + d.ox * outDist + d.sx * sideDist;
          const z = d.z + d.oz * outDist + d.sz * sideDist;
          const y = canPlace(x, z, { collider: true, roadMargin: 0.2, doorDist: 2.6, doorAxis: 2.0, spacing: 1.8, slope: 0.35 });
          if (y === null) continue;
          const angle = Math.atan2(-d.sz, d.sx); // longueur du banc le long du mur
          const ex = Math.cos(angle);
          const ez = -Math.sin(angle);
          pushBox('furniture', 1.5, 0.07, 0.42, x, y + 0.42, z, angle, false); // assise
          pushBox('furniture', 1.5, 0.35, 0.05, x - d.ox * 0.19, y + 0.49, z - d.oz * 0.19, angle, false); // dossier
          pushBox('furniture', 0.07, 0.42, 0.38, x - ex * 0.6, y, z - ez * 0.6, angle, false); // pieds
          pushBox('furniture', 0.07, 0.42, 0.38, x + ex * 0.6, y, z + ez * 0.6, angle, false);
          pushCollider(1.5, 0.85, 0.5, x, y, z, angle);
          benches += 1;
          placedBench = true;
        }
      }
    }

    // --- 4) Boîtes aux lettres (côté opposé au lampadaire, sans collider) ------
    let mailboxes = 0;
    for (const d of doorFrames) {
      if (mailboxes >= 41) break;
      if (rnd() < 0.25) continue;
      const x = d.x - d.sx * (d.width / 2 + 0.5) + d.ox * 0.7;
      const z = d.z - d.sz * (d.width / 2 + 0.5) + d.oz * 0.7;
      const y = canPlace(x, z, { collider: false, roadMargin: 0.15, doorDist: 1.0, doorAxis: 1.0, spacing: 0.9, slope: 0.5 });
      if (y === null) continue;
      pushBox('frame', 0.05, 0.95, 0.05, x, y - 0.03, z, 0, false);
      pushBox('frame', 0.3, 0.24, 0.24, x, y + 0.92, z, 0, false);
      mailboxes += 1;
    }

    // --- 5) Tas de bois et 6) tonneaux adossés aux bâtiments -------------------
    let woodpiles = 0;
    let barrels = 0;
    for (const b of this.data.buildings) {
      const pts = b.polygon;
      if (pts.length < 3) continue;
      // Arêtes candidates dans un ordre déterministe (départ aléatoire figé) :
      // on essaie toutes les arêtes jusqu'à en trouver une valide.
      const edgeAt = (i: number) => {
        const a = pts[i % pts.length];
        const c = pts[(i + 1) % pts.length];
        const dx = c[0] - a[0];
        const dz = c[1] - a[1];
        const len = Math.hypot(dx, dz);
        if (len < 1.6) return null;
        let ox = -dz / len;
        let oz = dx / len;
        const mx = (a[0] + c[0]) / 2;
        const mz = (a[1] + c[1]) / 2;
        if (pointInPolygon(mx + ox * 0.8, mz + oz * 0.8, pts)) {
          ox = -ox;
          oz = -oz;
        }
        return { mx, mz, dx: dx / len, dz: dz / len, ox, oz };
      };
      const startIdx = Math.floor(rnd() * pts.length);
      if (woodpiles < 30 && rnd() > 0.4) {
        for (let e = 0; e < pts.length && woodpiles < 30; e++) {
          const edge = edgeAt(startIdx + e);
          if (!edge) continue;
          const x = edge.mx + edge.ox * 0.85;
          const z = edge.mz + edge.oz * 0.85;
          const y = canPlace(x, z, COLLIDER_RULE);
          if (y === null) continue;
          const angle = Math.atan2(-edge.dz, edge.dx);
          let ly = y;
          for (const count of [3, 2, 1]) {
            for (let k = 0; k < count; k++) {
              const off = (k - (count - 1) / 2) * 0.16;
              pushBox('furniture', 0.8, 0.14, 0.14, x + edge.ox * off, ly, z + edge.oz * off, angle, false);
            }
            ly += 0.14;
          }
          pushCollider(0.9, 0.46, 0.55, x, y, z, angle);
          woodpiles += 1;
          break;
        }
      }
      if (barrels < 40 && rnd() > 0.45) {
        const count = 2 + Math.floor(rnd() * 2);
        for (let e = 0; e < pts.length && barrels < 40; e++) {
          const edge = edgeAt(startIdx + e);
          if (!edge) continue;
          let placedAny = false;
          for (let k = 0; k < count && barrels < 40; k++) {
            const along = (k - (count - 1) / 2) * 0.75;
            const x = edge.mx + edge.ox * 0.8 + edge.dx * along;
            const z = edge.mz + edge.oz * 0.8 + edge.dz * along;
            const y = canPlace(x, z, COLLIDER_RULE);
            if (y === null) continue;
            pushCylinder('furniture', 0.27, 0.82, 8, x, y - 0.04, z, true);
            barrels += 1;
            placedAny = true;
          }
          if (placedAny) break;
        }
      }
    }

    // --- 7) Cairns de pierres dans les champs (sans collider) ------------------
    let cairns = 0;
    const bounds = this.mapBounds;
    for (let gx = bounds.minX + 25; gx <= bounds.maxX - 25 && cairns < 100; gx += 36) {
      for (let gz = bounds.minZ + 25; gz <= bounds.maxZ - 25 && cairns < 100; gz += 36) {
        const x = gx + (rnd() - 0.5) * 26;
        const z = gz + (rnd() - 0.5) * 26;
        if (rnd() < 0.35) continue;
        const y = canPlace(x, z, { collider: false, roadMargin: 1.2, doorDist: 2.5, doorAxis: 1.5, spacing: 2.5, slope: 0.6 });
        if (y === null) continue;
        const stones = 3 + Math.floor(rnd() * 3);
        let sy = y - 0.03;
        let radius = 0.24 + rnd() * 0.08;
        for (let k = 0; k < stones; k++) {
          const geometry = new THREE.SphereGeometry(radius, 6, 4);
          geometry.scale(1, 0.65, 1);
          geometry.translate(x + (rnd() - 0.5) * 0.08, sy + radius * 0.55, z + (rnd() - 0.5) * 0.08);
          buckets.street.push(geometry);
          sy += radius * 0.9;
          radius *= 0.72;
        }
        cairns += 1;
      }
    }

    // --- 8) Plaques d'égout sur les chaussées (sans collider) ------------------
    let manholes = 0;
    for (const path of roadPaths) {
      if (path.road.highway === 'track' || manholes >= 130) continue;
      for (let s = rnd() * 20; s < path.total - 2 && manholes < 130; s += 20) {
        const p = sampleRoad(path, s);
        const off = (rnd() - 0.5) * Math.max(0.5, path.road.width - 1.4);
        const x = p.x + -p.dz * off;
        const z = p.z + p.dx * off;
        if (insideBuilding(x, z, 0.3)) continue;
        let tooClose = false;
        for (const q of placed) {
          if (Math.hypot(x - q.x, z - q.z) < 1.0) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;
        const g0 = this.getGroundHeight(x, z);
        let min = g0;
        let max = g0;
        for (const [ox, oz] of [
          [0.4, 0],
          [-0.4, 0],
          [0, 0.4],
          [0, -0.4],
        ] as const) {
          const g = this.getGroundHeight(x + ox, z + oz);
          if (g < min) min = g;
          if (g > max) max = g;
        }
        if (max - min > 0.15) continue;
        const geometry = new THREE.CylinderGeometry(0.32, 0.32, 0.035, 10);
        geometry.translate(x, max + 0.09, z);
        buckets.frame.push(geometry);
        placed.push({ x, z });
        manholes += 1;
      }
    }

    // --- 9) Marquage au sol : ligne discontinue axiale (sans collider) ---------
    let dashes = 0;
    const center = this.data.targetCenter;
    for (const path of roadPaths) {
      const highway = path.road.highway;
      if (highway !== 'secondary' && highway !== 'unclassified') continue;
      const maxDist = highway === 'secondary' ? 320 : 170;
      for (let s = 3; s < path.total - 3 && dashes < 420; s += 6) {
        const p = sampleRoad(path, s);
        if (Math.hypot(p.x - center.x, p.z - center.z) > maxDist) continue;
        if (insideBuilding(p.x, p.z, 0.2)) continue;
        let tooClose = false;
        for (const q of placed) {
          if (Math.hypot(p.x - q.x, p.z - q.z) < 1.5) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;
        const half = 1.3;
        const ga = this.getGroundHeight(p.x - p.dx * half, p.z - p.dz * half);
        const gb = this.getGroundHeight(p.x + p.dx * half, p.z + p.dz * half);
        const gc = this.getGroundHeight(p.x, p.z);
        const max = Math.max(ga, gb, gc);
        if (max - Math.min(ga, gb, gc) > 0.22) continue;
        pushBox('street', 2.6, 0.02, 0.13, p.x, max + 0.085, p.z, Math.atan2(-p.dz, p.dx), false);
        dashes += 1;
      }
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
    this.sun = sun;
    this.hemi = new THREE.HemisphereLight(0xbfd4ff, 0x35402d, this.ambience.hemiDay);
    scene.add(this.hemi);
  }

  override applyNightFactor(f: number): void {
    super.applyNightFactor(f);
    // Réutilise les lampes émissives existantes (aucune nouvelle lumière
    // dynamique) : elles brillent davantage la nuit. Le jour, la valeur
    // historique (1,6) est conservée.
    this.lampMaterial.emissiveIntensity = THREE.MathUtils.lerp(1.6, 2.8, f);
  }
}
