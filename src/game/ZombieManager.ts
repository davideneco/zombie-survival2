import * as THREE from 'three/webgpu';
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { GameAssets } from '../world/assets';
import { Level } from '../world/Level';
import { Player } from '../player/Player';
import { ZombieConfig, HitZone, HitZoneName, waveParams, WaveParams } from './ZombieConfig';
import { Effects } from '../weapon/Effects';
import { NavGrid, NavPoint } from './NavGrid';
import { simplifyGeometry } from '../world/geometry';

type ZombieState = 'spawning' | 'chase' | 'attack' | 'stagger' | 'dead';

/** LOD de rendu (phase 4) : distances d'hystérésis anti-popping. */
const LOD_ENTER_DIST = 45; // passe au modèle simplifié au-delà (m)
const LOD_EXIT_DIST = 35; // repasse au modèle complet en deçà (m)
/** Fraction de triangles conservée par le modèle simplifié. */
const LOD_KEEP_RATIO = 0.2;

interface Zombie {
  /** Identifiant stable pour la réplication co-op (phase 8) — contrairement
   *  à l'index dans le tableau, il ne change pas à la suppression d'un pair. */
  readonly id: number;
  root: THREE.Group;
  /** Altitude du sol sous le zombie, mise à jour avec le MNT de la map. */
  groundY: number;
  /** Modèle enfant (pour le penchement procedural en course). */
  model: THREE.Object3D | null;
  mixer: THREE.AnimationMixer;
  actions: Record<string, THREE.AnimationAction>;
  current: string | null;
  state: ZombieState;
  hp: number;
  /** Compte à rebours de la sortie de terre au spawn. */
  spawnTimer: number;
  /** Variance de vitesse d'animation par zombie (désynchronisation). */
  animVariance: number;
  /** Cooldown avant le prochain coup. */
  attackTimer: number;
  /** Coup en préparation (windup) : compte à rebours avant l'impact. */
  windupTimer: number;
  staggerTimer: number;
  /** Temps avant suppression du cadavre. */
  deathTimer: number;
  /** Direction de chute (direction du tir, normalisée XZ). */
  deathDir: THREE.Vector2;
  /** Temps écoulé depuis la mort (pour le glissement d'impact). */
  deathElapsed: number;
  /** Impulsion de recul sur les coups non mortels (m/s, décroissante). */
  knockback: THREE.Vector2;
  /** Vitesse propre (config × multiplicateur de vague). */
  speed: number;
  config: ZombieConfig;
  /** Phase 3 : chemin A* courant et index du waypoint suivi. */
  path: NavPoint[] | null;
  pathIndex: number;
  /** Recalcul du chemin (secondes) et dernière cible connue. */
  repathTimer: number;
  goalX: number;
  goalZ: number;
  /** Ligne de vue mise en cache (échantillonnage grille coûteux). */
  losTimer: number;
  losCached: boolean;
  /** Anti-blocage : temps sans progression, écart latéral en cours. */
  stuckTime: number;
  nudgeTime: number;
  nudgeSign: number;
  lastX: number;
  lastZ: number;
  /** LOD de rendu : meshes simplifiés jumelés aux meshes complets. */
  lodMeshes: { full: THREE.SkinnedMesh; lod: THREE.SkinnedMesh }[];
  /** true = modèle simplifié actuellement affiché. */
  lodActive: boolean;
}

export interface ZombieCallbacks {
  onPlayerDamage: (amount: number) => void;
  /** `remote` = true quand le kill résulte d'un tir du joueur distant
   *  (co-op hôte, phase 8) : le score est alors crédité au client. */
  onKill: (points: number, remote: boolean) => void;
  /** Tous les zombies de la vague sont morts. */
  onWaveCleared: (wave: number) => void;
  /** Co-op hôte (phase 8) : un zombie a frappé le joueur DISTANT — à
   *  transmettre au client par le réseau. Absent en solo. */
  onRemotePlayerDamage?: (amount: number) => void;
}

/** Cible distante du co-op (hôte) : position et état du joueur client. */
export interface RemoteTarget {
  position: THREE.Vector3;
  alive: boolean;
}

const TMP_DIR = new THREE.Vector3();
const TMP_STEER = new THREE.Vector3();

/**
 * Gestionnaire de zombies (survival) : spawn, IA de poursuite simple,
 * attaque au contact avec windup, stagger aux impacts, animation de mort
 * puis suppression du cadavre. Data-driven via ZombieConfig.
 *
 * Le raycast des tirs ne teste PAS le skinned mesh (24k triangles pour
 * infected, ~83k pour Walker) mais une hitbox capsule invisible par zombie
 * — performant et robuste.
 * Phase 1 : poursuite directe + évitement par push-out AABB. Le
 * pathfinding (navmesh) arrive en phase 3.
 */
export class ZombieManager {
  readonly group = new THREE.Group();
  readonly zombies: Zombie[] = [];
  /** Grille de navigation du niveau (A*, ligne de vue) — phase 3. */
  readonly nav: NavGrid;

  /** État de la vague courante (spawn piloté par vagues, phase 2). */
  private wave = 0;
  private waveTotal = 0;
  private spawnedInWave = 0;
  private waveActive = false;
  private spawnTimer = 0;
  private params: WaveParams = waveParams(1);
  /** Compteur d'identifiants stables pour la réplication co-op (phase 8). */
  private nextZombieId = 1;
  /** Raycaster réutilisé pour les tirs distants résolus par l'hôte (co-op). */
  private readonly remoteRaycaster = new THREE.Raycaster();
  /** Bonus de PV appliqué à la création des zombies (nuit : ×1,1 à nuit
   *  noire) — piloté chaque frame par Game depuis le cycle jour/nuit. */
  healthBonus = 1;

  private readonly proto: THREE.Group | null;
  private readonly clips: THREE.AnimationClip[];
  /** Tampons réutilisés pour les candidats de la broadphase (pas d'allocation par frame). */
  private readonly nearbyZombie: number[] = [];
  private readonly nearbyZombieMore: number[] = [];
  /** Géométries de hitbox par zone (partagées entre zombies). */
  private readonly zoneGeos: Record<HitZoneName, THREE.BufferGeometry>;
  private readonly hitMaterial = new THREE.MeshBasicMaterial({ visible: false });
  /**
   * Géométries LOD simplifiées, indexées par ordre de traversée des
   * skinned meshes du prototype (partagées entre tous les zombies).
   * Remplie async par buildLodGeometries ; vide tant que non prête.
   */
  private lodGeos: (THREE.BufferGeometry | null)[] = [];

  constructor(
    scene: THREE.Scene,
    private readonly level: Level,
    assets: GameAssets,
    private readonly config: ZombieConfig,
    private readonly effects: Effects,
    private readonly callbacks: ZombieCallbacks,
  ) {
    this.proto = assets.models[config.modelKey] ?? null;
    this.clips = assets.animations[config.modelKey] ?? [];
    if (!this.proto) console.warn(`[Zombies] Modèle "${config.modelKey}" manquant`);
    if (this.clips.length === 0) console.warn(`[Zombies] Aucune animation pour "${config.modelKey}"`);

    // Géométries de hitbox par zone (tête / torse / jambes), dimensions
    // dérivées de la hauteur normalisée du zombie.
    const h = config.height;
    this.zoneGeos = {} as Record<HitZoneName, THREE.BufferGeometry>;
    for (const [name, def] of Object.entries(config.hitZones) as [HitZoneName, HitZone][]) {
      this.zoneGeos[name] =
        def.shape === 'sphere'
          ? new THREE.SphereGeometry(def.radius * h, 12, 10)
          : new THREE.CapsuleGeometry(def.radius * h, (def.length ?? 0) * h, 4, 8);
    }
    scene.add(this.group);
    // Inflation volontairement modeste : des portes de 1,7 m doivent rester
    // franchissables dans la grille, le push-out AABB gère le contact.
    this.nav = NavGrid.build(level, { agentRadius: config.radius * 0.55 });

    // LOD de rendu : simplification async du prototype (meshoptimizer).
    // Non bloquante — les zombies spawnés avant la fin sont équipés
    // rétroactivement par buildLodGeometries.
    void this.buildLodGeometries();
  }

  /**
   * Construit les géométries LOD du prototype. SimplifyModifier préserve
   * tous les attributs, y compris skinIndex/skinWeight : le maillage
   * simplifié reste skinné et suit le même squelette que le modèle
   * complet (seuls les sommets conservés gardent leur binding d'origine).
   *
   * Le modèle source est NON soudé (3 sommets par triangle, chaque
   * triangle est une île) : meshoptimizer ne peut réduire aucune arête
   * dans ces conditions. D'où le mergeVertices préalable — il ne
   * fusionne que des sommets identiques sur TOUS les attributs (position,
   * normale, uv, skinIndex, skinWeight), donc les coutures de peau et de
   * texture sont préservées.
   */
  private async buildLodGeometries(): Promise<void> {
    if (!this.proto) return;
    const sources: THREE.SkinnedMesh[] = [];
    this.proto.traverse((o) => {
      if ((o as THREE.SkinnedMesh).isSkinnedMesh) sources.push(o as THREE.SkinnedMesh);
    });
    const geos: (THREE.BufferGeometry | null)[] = [];
    for (const src of sources) {
      try {
        const welded = mergeVertices(src.geometry);
        const simplified = await simplifyGeometry(welded, LOD_KEEP_RATIO);
        geos.push(simplified !== welded ? simplified : null);
      } catch (e) {
        console.warn('[Zombies] Échec de la simplification LOD :', e);
        geos.push(null);
      }
    }
    this.lodGeos = geos;
    // Équipe les zombies déjà spawnés pendant la simplification.
    for (const z of this.zombies) this.attachLod(z);
  }

  /**
   * Ajoute les meshes LOD à un zombie : chaque mesh simplifié est jumelé
   * au mesh complet du clone (même ordre de traversée que le prototype),
   * partage son squelette, son matériau et sa transformation locale.
   * Sans effet tant que les géométries LOD ne sont pas prêtes.
   */
  private attachLod(z: Zombie): void {
    if (!z.model || z.lodMeshes.length > 0 || this.lodGeos.length === 0) return;
    const full: THREE.SkinnedMesh[] = [];
    z.model.traverse((o) => {
      if ((o as THREE.SkinnedMesh).isSkinnedMesh) full.push(o as THREE.SkinnedMesh);
    });
    for (let i = 0; i < full.length; i++) {
      const geo = this.lodGeos[i];
      if (!geo) continue;
      const src = full[i];
      const lod = new THREE.SkinnedMesh(geo, src.material);
      lod.name = `${src.name}_lod`;
      // Même squelette et même bind matrix : la déformation est identique.
      lod.bind(src.skeleton, src.bindMatrix);
      lod.bindMode = src.bindMode;
      lod.position.copy(src.position);
      lod.quaternion.copy(src.quaternion);
      lod.scale.copy(src.scale);
      lod.castShadow = true;
      lod.receiveShadow = true;
      lod.frustumCulled = false; // comme les meshes complets
      lod.raycast = () => {}; // le raycast des tirs utilise les hitbox capsules
      lod.visible = false;
      src.parent?.add(lod);
      z.lodMeshes.push({ full: src, lod });
    }
  }

  /** Bascule l'affichage complet/simplifié d'un zombie (LOD). */
  private setLod(z: Zombie, active: boolean): void {
    z.lodActive = active;
    for (const pair of z.lodMeshes) {
      pair.full.visible = !active;
      pair.lod.visible = active;
    }
  }

  /** Fait apparaître un zombie à (x, z). Retourne son index.
   *  `countInWave` : compte dans le total de la vague courante. */
  spawnAt(x: number, z: number, countInWave = false): number {
    const root = new THREE.Group();
    const groundY = this.level.getGroundHeight(x, z);
    // Spawn : le zombie démarre SOUS le sol et en sort (animation de spawn)
    root.position.set(x, groundY - this.config.height, z);

    let modelRef: THREE.Object3D | null = null;
    if (this.proto) {
      const model = skeletonClone(this.proto);
      modelRef = model;

      // Normalisation : hauteur cible = config.height
      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3());
      const s = size.y > 0 ? this.config.height / size.y : 1;
      model.scale.setScalar(s);
      model.updateMatrixWorld(true);

      // Le modèle est posé au sol, centré en X/Z sur le root
      const scaled = new THREE.Box3().setFromObject(model);
      const center = scaled.getCenter(new THREE.Vector3());
      model.position.set(-center.x, -scaled.min.y, -center.z);

      // Le skinned mesh ne sert qu'au rendu : on désactive son raycast
      // (la hitbox capsule ci-dessous fait le travail, bien moins chère).
      model.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          mesh.frustumCulled = false; // bounding sphere skinnée souvent fausse
          mesh.raycast = () => {};
        }
      });
      root.add(model);
    }

    // Hitboxes invisibles par zone : c'est elles que le raycast des tirs
    // teste (jamais le skinned mesh, bien trop cher).
    for (const [name, def] of Object.entries(this.config.hitZones) as [HitZoneName, HitZone][]) {
      const zone = new THREE.Mesh(this.zoneGeos[name], this.hitMaterial);
      zone.position.y = def.y * this.config.height;
      zone.visible = false; // non rendu ; le raycast teste quand même la géométrie
      zone.userData.zone = name;
      root.add(zone);
    }

    const index = this.zombies.length;
    root.userData.zombieIndex = index;
    this.group.add(root);

    const mixer = new THREE.AnimationMixer(root);
    const actions: Record<string, THREE.AnimationAction> = {};
    for (const clip of this.clips) {
      actions[clip.name] = mixer.clipAction(clip);
    }

    const zombie: Zombie = {
      id: this.nextZombieId++,
      root,
      groundY,
      model: modelRef,
      mixer,
      actions,
      current: null,
      state: 'spawning',
      hp: this.config.health * this.params.healthMul * this.healthBonus,
      spawnTimer: this.config.spawnDuration,
      animVariance: 0.9 + Math.random() * 0.2,
      attackTimer: 0,
      windupTimer: 0,
      staggerTimer: 0,
      deathTimer: 0,
      deathDir: new THREE.Vector2(0, 1),
      deathElapsed: 0,
      knockback: new THREE.Vector2(),
      speed: this.config.speed * this.params.speedMul,
      config: this.config,
      path: null,
      pathIndex: 0,
      repathTimer: 0,
      goalX: x,
      goalZ: z,
      losTimer: 0,
      losCached: false,
      stuckTime: 0,
      nudgeTime: 0,
      nudgeSign: 1,
      lastX: x,
      lastZ: z,
      lodMeshes: [],
      lodActive: false,
    };
    this.zombies.push(zombie);
    // LOD : équipe le zombie si les géométries simplifiées sont prêtes.
    this.attachLod(zombie);
    if (countInWave) this.spawnedInWave++;

    // Animation de spawn : hurlement (Scream) calé sur la durée de sortie
    // de terre + gerbe de poussière au point de spawn.
    this.play(zombie, this.config.clips.spawn, true);
    const spawnAction = zombie.actions[this.config.clips.spawn];
    if (spawnAction) {
      spawnAction.timeScale = spawnAction.getClip().duration / this.config.spawnDuration;
    }
    this.effects.dirtBurst(new THREE.Vector3(x, groundY + 0.1, z));
    return index;
  }

  /**
   * Clip de locomotion adapté à la vitesse + timeScale synchronisé avec
   * le déplacement réel (anti foot-sliding) : les pieds collent au sol.
   * Chaque zombie démarre à une phase aléatoire et avec une légère
   * variance de vitesse : fini la marche en chœur robotique.
   */
  private playLocomotion(z: Zombie): void {
    const run = z.speed > 1.5;
    const name = run ? z.config.clips.run : z.config.clips.walk;
    const changed = z.current !== name;
    this.play(z, name);
    const action = z.actions[name];
    if (action) {
      if (changed) action.time = Math.random() * action.getClip().duration;
      const natural = run ? z.config.runClipSpeed : z.config.walkClipSpeed;
      action.timeScale =
        THREE.MathUtils.clamp(z.speed / natural, 0.5, 2) * z.animVariance;
    }
  }

  /** Démarre une vague : paramètres de difficulté + spawn immédiat. */
  startWave(wave: number): void {
    this.wave = wave;
    this.params = waveParams(wave);
    this.waveTotal = this.params.total;
    this.spawnedInWave = 0;
    this.waveActive = true;
    this.spawnTimer = 0; // premier spawn dès la frame suivante
  }

  /** Zombies restant à tuer dans la vague (non spawnés + vivants). */
  get remainingInWave(): number {
    const alive = this.zombies.filter((z) => z.state !== 'dead').length;
    return Math.max(this.waveTotal - this.spawnedInWave, 0) + alive;
  }

  /** Spawn initial + réapprovisionnement périodique (phase 1, conservé
   *  pour les tests) : la boucle de jeu utilise startWave() à la place. */
  reset(): void {
    this.clear();
    this.waveActive = false;
    this.wave = 0;
    this.spawnedInWave = 0;
    this.waveTotal = 0;
  }

  private clear(): void {
    for (const z of this.zombies) {
      this.group.remove(z.root);
      z.mixer.stopAllAction();
    }
    this.zombies.length = 0;
  }

  private play(z: Zombie, name: string, once = false): void {
    const next = z.actions[name];
    if (!next) return;
    const prev = z.current ? z.actions[z.current] : null;
    if (z.current === name && !once) return;
    // Animation "once" déjà jouée (ex. attaque enchaînée) : on la relance.
    if (z.current === name && once) {
      next.reset().play();
      return;
    }
    next.reset();
    next.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, once ? 1 : Infinity);
    next.clampWhenFinished = once;
    next.enabled = true;
    if (prev && prev !== next) {
      next.crossFadeFrom(prev, 0.2, false);
    }
    next.play();
    z.current = name;
  }

  /** Gèle les déplacements/attaques (tests headless déterministes). */
  debugFreeze = false;

  /**
   * @param remote cible distante optionnelle (co-op hôte, phase 8) : chaque
   *   zombie poursuit le joueur — local ou distant — le plus proche. Null en
   *   solo : comportement strictement inchangé.
   */
  update(dt: number, player: Player, remote: RemoteTarget | null = null): void {
    // --- Spawn piloté par la vague courante ---
    if (this.waveActive) {
      const alive = this.zombies.filter((z) => z.state !== 'dead').length;
      const toSpawn = this.waveTotal - this.spawnedInWave;
      if (toSpawn > 0 && alive < this.params.maxAlive) {
        this.spawnTimer -= dt;
        if (this.spawnTimer <= 0) {
          this.spawnTimer = this.params.spawnInterval;
          this.spawnAwayFrom(player, 10, true);
        }
      } else if (toSpawn <= 0 && alive === 0) {
        // Vague terminée : tous spawnés, tous morts
        this.waveActive = false;
        this.callbacks.onWaveCleared(this.wave);
      }
    }

    for (let i = this.zombies.length - 1; i >= 0; i--) {
      const z = this.zombies[i];
      z.mixer.update(dt);

      if (z.state === 'dead') {
        z.deathElapsed += dt;
        // Glissement d'impact : le cadavre glisse dans la direction du
        // tir avec une décroissance exponentielle ( sensation de poids ).
        const slide = 1.4 * Math.exp(-5 * z.deathElapsed);
        z.root.position.x += z.deathDir.x * slide * dt;
        z.root.position.z += z.deathDir.y * slide * dt;
        // Ensevelissement progressif en fin de vie : le cadavre s'enfonce
        // dans le sol au lieu de disparaître d'un coup (pop).
        if (this.level.hasTerrain) {
          z.groundY = this.level.getGroundHeight(z.root.position.x, z.root.position.z);
          const burial = z.deathTimer < 1.5 ? (1.5 - z.deathTimer) * 0.6 : 0;
          z.root.position.y = z.groundY - burial;
        } else if (z.deathTimer < 1.5) {
          z.root.position.y -= dt * 0.6;
        }
        z.deathTimer -= dt;
        if (z.deathTimer <= 0) {
          this.group.remove(z.root);
          z.mixer.stopAllAction();
          this.zombies.splice(i, 1);
          // Réindexe les userData.zombieIndex
          this.zombies.forEach((zz, j) => (zz.root.userData.zombieIndex = j));
        }
        continue;
      }

      // Le penchement est réinitialisé chaque frame ; seule la poursuite
      // le réapplique (lean avant en course).
      if (z.model) z.model.rotation.x = 0;

      if (z.state === 'spawning') {
        // Sortie de terre : le root monte de -height au sol en ease-out.
        // Avance même en debugFreeze (sinon les tests visent des zombies
        // souterrains) — seul le déplacement/attaque est gelé.
        z.spawnTimer -= dt;
        const t = 1 - Math.max(z.spawnTimer, 0) / z.config.spawnDuration;
        const ease = 1 - Math.pow(1 - t, 3);
        z.groundY = this.level.getGroundHeight(z.root.position.x, z.root.position.z);
        z.root.position.y = z.groundY - z.config.height * (1 - ease);
        if (z.spawnTimer <= 0) {
          z.root.position.y = z.groundY;
          z.state = 'chase';
          this.playLocomotion(z);
          this.effects.dirtBurst(z.root.position.clone().setY(z.groundY + 0.1));
        }
        continue;
      }

      if (this.debugFreeze) continue;

      const p = z.root.position;
      // Suit le relief pendant la poursuite, l’attaque et le stagger.
      z.groundY = this.level.getGroundHeight(p.x, p.z);
      p.y = z.groundY;
      // Co-op (hôte) : le zombie vise le joueur vivant le plus proche,
      // local ou distant. Sans cible distante : le joueur local, comme avant.
      let targetX = player.position.x;
      let targetY = player.position.y;
      let targetZ = player.position.z;
      let targetAlive = player.alive;
      let targetIsRemote = false;
      if (remote && remote.alive) {
        const dLocal = Math.hypot(targetX - p.x, targetZ - p.z);
        const dRemote = Math.hypot(remote.position.x - p.x, remote.position.z - p.z);
        if (dRemote < dLocal) {
          targetX = remote.position.x;
          targetY = remote.position.y;
          targetZ = remote.position.z;
          targetAlive = remote.alive;
          targetIsRemote = true;
        }
      }
      TMP_DIR.set(targetX - p.x, 0, targetZ - p.z);
      const dist = TMP_DIR.length();
      const verticalDist = Math.abs(targetY - p.y);

      if (z.state === 'stagger') {
        // Recul d'impact (knockback décroissant)
        p.x += z.knockback.x * dt;
        p.z += z.knockback.y * dt;
        z.knockback.multiplyScalar(Math.exp(-6 * dt));
        z.staggerTimer -= dt;
        if (z.staggerTimer <= 0) {
          z.state = 'chase';
          this.playLocomotion(z);
        }
        this.syncGround(z);
        continue;
      }

      if (z.state === 'attack') {
        // Face au joueur pendant l'attaque
        this.faceDir(z, TMP_DIR.x, TMP_DIR.z);
        z.windupTimer -= dt;
        z.attackTimer -= dt;
        if (z.windupTimer <= 0) {
          // Impact : le joueur est-il toujours à portée ?
          if (dist <= z.config.attackRange * 1.25 && verticalDist <= 1.5 && targetAlive) {
            // Co-op hôte : la cible distante est blessée via le réseau.
            if (targetIsRemote) this.callbacks.onRemotePlayerDamage?.(z.config.damage);
            else this.callbacks.onPlayerDamage(z.config.damage);
          }
          z.windupTimer = Infinity; // un seul impact par attaque
        }
        if (z.attackTimer <= 0) {
          z.state = dist <= z.config.attackRange && verticalDist <= 1.5 ? 'attack' : 'chase';
          if (z.state === 'chase') this.playLocomotion(z);
          else {
            // Remet une attaque si le joueur reste au contact
            z.attackTimer = z.config.attackCooldown;
            z.windupTimer = z.config.attackWindup;
            this.playAttack(z);
          }
        }
        this.syncGround(z);
        continue;
      }

      // --- chase ---
      z.attackTimer = Math.max(z.attackTimer - dt, 0);
      if (dist <= z.config.attackRange && verticalDist <= 1.5 && z.attackTimer <= 0 && targetAlive) {
        z.state = 'attack';
        z.attackTimer = z.config.attackCooldown;
        z.windupTimer = z.config.attackWindup;
        this.playAttack(z);
        continue;
      }

      const steer = this.steering(z, targetX, targetZ, dist, dt);
      if (steer) {
        p.x += steer.x * z.speed * dt;
        p.z += steer.z * z.speed * dt;
        // Anti-blocage : un zombie qui ne progresse plus (coincé sur une caisse,
        // un angle de mur) fait un écart latéral et recalcule son chemin au lieu
        // de rester planté indéfiniment.
        const progressed = Math.hypot(p.x - z.lastX, p.z - z.lastZ);
        z.lastX = p.x;
        z.lastZ = p.z;
        if (progressed < z.speed * dt * 0.3) z.stuckTime += dt;
        else z.stuckTime = Math.max(0, z.stuckTime - dt * 2);
        if (z.stuckTime > 0.45) {
          z.stuckTime = 0;
          z.nudgeTime = 0.45;
          z.nudgeSign = Math.random() < 0.5 ? -1 : 1;
          z.path = null;
          z.repathTimer = 0;
        }
        if (z.nudgeTime > 0) {
          z.nudgeTime -= dt;
          p.x += -steer.z * z.nudgeSign * z.speed * dt;
          p.z += steer.x * z.nudgeSign * z.speed * dt;
        }
        this.faceDir(z, steer.x, steer.z);
        // Penchement avant proportionnel à la vitesse (plus de poids)
        if (z.model) z.model.rotation.x = Math.min(z.speed * 0.04, 0.15);
      }
      this.resolveCollisions(z);
      this.syncGround(z);
    }

    // Séparation zombie/zombie (évite l'empilement)
    for (let i = 0; i < this.zombies.length; i++) {
      const a = this.zombies[i];
      if (a.state === 'dead') continue;
      for (let j = i + 1; j < this.zombies.length; j++) {
        const b = this.zombies[j];
        if (b.state === 'dead') continue;
        const dx = b.root.position.x - a.root.position.x;
        const dz = b.root.position.z - a.root.position.z;
        const minDist = a.config.radius + b.config.radius;
        const d2 = dx * dx + dz * dz;
        if (d2 > 0.0001 && d2 < minDist * minDist) {
          const d = Math.sqrt(d2);
          const push = ((minDist - d) / d) * 0.5;
          a.root.position.x -= dx * push;
          a.root.position.z -= dz * push;
          b.root.position.x += dx * push;
          b.root.position.z += dz * push;
        }
      }
    }
    // La séparation a encore déplacé les racines : rééchantillonner le MNT.
    for (const z of this.zombies) {
      if (z.state !== 'dead' && z.state !== 'spawning') this.syncGround(z);
    }

    // --- LOD de rendu : modèle simplifié au loin, hystérésis anti-popping ---
    // Distance horizontale joueur/zombie, comme l'IA. N'affecte ni hitbox,
    // ni IA, ni animations de gameplay (mêmes squelette et mixer).
    for (const z of this.zombies) {
      if (z.lodMeshes.length === 0) continue;
      const dx = z.root.position.x - player.position.x;
      const dz = z.root.position.z - player.position.z;
      const d2 = dx * dx + dz * dz;
      if (!z.lodActive && d2 > LOD_ENTER_DIST * LOD_ENTER_DIST) this.setLod(z, true);
      else if (z.lodActive && d2 < LOD_EXIT_DIST * LOD_EXIT_DIST) this.setLod(z, false);
    }
  }

  /**
   * Phase 3 — direction normalisée à suivre pour atteindre la cible (tx, tz)
   * : joueur local, ou joueur distant en co-op hôte (phase 8).
   *
   * - Ligne de vue libre (mise en cache 0,2 s) : poursuite directe, comme avant.
   * - Sinon : chemin A* sur la grille du niveau, recalculé toutes les
   *   0,7-1,3 s ou quand le joueur a bougé de plus de 1,5 m. Le zombie suit
   *   le waypoint courant et passe au suivant à moins de 0,6 m.
   * - Aucun chemin trouvé : repli sur la direction directe (comportement
   *   historique) pour ne jamais figer un zombie.
   */
  private steering(z: Zombie, tx: number, tz: number, dist: number, dt: number): THREE.Vector3 | null {
    const p = z.root.position;

    z.losTimer -= dt;
    if (z.losTimer <= 0) {
      z.losTimer = 0.2 + Math.random() * 0.1;
      z.losCached = dist < 45 && this.nav.hasLineOfSight(p.x, p.z, tx, tz);
    }

    TMP_STEER.set(tx - p.x, 0, tz - p.z);
    if (TMP_STEER.lengthSq() < 1e-6) return null;

    if (z.losCached) {
      z.path = null;
      return TMP_STEER.normalize();
    }

    z.repathTimer -= dt;
    const goalMoved = Math.hypot(tx - z.goalX, tz - z.goalZ) > 1.5;
    if (!z.path || z.repathTimer <= 0 || goalMoved) {
      z.path = this.nav.findPath(p.x, p.z, tx, tz);
      z.pathIndex = 0;
      z.goalX = tx;
      z.goalZ = tz;
      z.repathTimer = 0.7 + Math.random() * 0.6;
    }

    if (z.path && z.path.length > 0) {
      // Avance dans le chemin tant que le waypoint est atteint
      while (z.pathIndex < z.path.length) {
        const wp = z.path[z.pathIndex];
        if (Math.hypot(wp.x - p.x, wp.z - p.z) > 0.6) break;
        z.pathIndex += 1;
      }
      if (z.pathIndex < z.path.length) {
        const wp = z.path[z.pathIndex];
        TMP_STEER.set(wp.x - p.x, 0, wp.z - p.z);
        if (TMP_STEER.lengthSq() > 1e-6) return TMP_STEER.normalize();
      }
    }
    // Repli : direction directe (évite tout zombie immobile)
    return TMP_STEER.normalize();
  }

  /** Replace un zombie vivant sur le triangle de terrain sous sa position. */
  private syncGround(z: Zombie): void {
    z.groundY = this.level.getGroundHeight(z.root.position.x, z.root.position.z);
    z.root.position.y = z.groundY;
  }

  /** Attaque aléatoirement avec le clip Attack ou Bite (variété). */
  private playAttack(z: Zombie): void {
    const clip = Math.random() < 0.5 ? z.config.clips.attack : z.config.clips.bite;
    this.play(z, clip, true);
  }

  private faceDir(z: Zombie, dx: number, dz: number): void {
    if (dx * dx + dz * dz < 1e-8) return;
    // Le modèle fait face à +Z : rotation.y = atan2(dx, dz)
    z.root.rotation.y = Math.atan2(dx, dz) + z.config.modelYawOffset;
  }

  /** Push-out cercle vs AABB des colliders du niveau (évitement simple). */
  private resolveCollisions(z: Zombie): void {
    const p = z.root.position;
    const r = z.config.radius;
    const grid = this.level.colliderGrid;
    const colliders = this.level.colliders;
    const stamp = grid.newStamp();
    const candidates = this.nearbyZombie;
    candidates.length = 0;
    // Broadphase (phase 4) : requête large autour du zombie. Contrairement à
    // Player.stepAxis, un push-out déplace le zombie PENDANT la boucle : s'il
    // s'éloigne de la zone interrogée, on réinterroge autour de sa position
    // (même marqueur = pas de doublon) et on fusionne les nouveaux indices
    // dans la file triée. Les indices déjà atteints ne sont pas retestés,
    // comme dans le parcours complet d'origine : résultats inchangés.
    const margin = grid.cellSize;
    let qx = p.x;
    let qz = p.z;
    grid.query(qx - r - margin, qz - r - margin, qx + r + margin, qz + r + margin, stamp, candidates);
    candidates.sort((a, b) => a - b);
    for (let i = 0; i < candidates.length; i++) {
      const index = candidates[i];
      if (Math.abs(p.x - qx) > margin / 2 || Math.abs(p.z - qz) > margin / 2) {
        qx = p.x;
        qz = p.z;
        const more = this.nearbyZombieMore;
        more.length = 0;
        grid.query(qx - r - margin, qz - r - margin, qx + r + margin, qz + r + margin, stamp, more);
        const tail = candidates.splice(i + 1);
        for (const idx of more) {
          if (idx > index) tail.push(idx); // indices déjà atteints : pas de re-test
        }
        tail.sort((a, b) => a - b);
        for (const idx of tail) candidates.push(idx);
      }
      const c = colliders[index];
      if (p.y >= c.max.y - 0.05) continue; // au-dessus du collider
      const cx = Math.max(c.min.x, Math.min(p.x, c.max.x));
      const cz = Math.max(c.min.z, Math.min(p.z, c.max.z));
      let dx = p.x - cx;
      let dz = p.z - cz;
      const d2 = dx * dx + dz * dz;
      if (d2 >= r * r) continue;
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2);
        const push = (r - d) / d;
        p.x += dx * push;
        p.z += dz * push;
      } else {
        // Centre dans la boîte : sortir par l'axe le moins pénétrant
        const penX = Math.min(p.x - c.min.x, c.max.x - p.x);
        const penZ = Math.min(p.z - c.min.z, c.max.z - p.z);
        if (penX < penZ) {
          p.x = p.x - c.min.x < c.max.x - p.x ? c.min.x - r : c.max.x + r;
        } else {
          p.z = p.z - c.min.z < c.max.z - p.z ? c.min.z - r : c.max.z + r;
        }
      }
    }
  }

  /** Spawn aléatoire sur un anneau autour du joueur, à distance minimale. */
  private spawnAwayFrom(player: Player, minDist: number, countInWave = false): void {
    // Les maps avec des points dédiés utilisent d’abord un anneau local :
    // les zombies restent jouables même sur une map de 800 m.
    if (this.level.spawnPoints.length > 0) {
      for (let attempt = 0; attempt < 24; attempt++) {
        const angle = Math.random() * Math.PI * 2;
        const radius = minDist + Math.random() * 35;
        const x = player.position.x + Math.cos(angle) * radius;
        const z = player.position.z + Math.sin(angle) * radius;
        if (this.level.isSpawnable(x, z)) {
          this.spawnAt(x, z, countInWave);
          return;
        }
      }
      // Secours : uniquement des points préparés, valides et assez lointains.
      const pool = this.level.spawnPoints.filter((p) =>
        Math.hypot(p.x - player.position.x, p.z - player.position.z) >= minDist &&
        this.level.isSpawnable(p.x, p.z),
      );
      // S'il n'y a aucun point valide, on réessaiera au prochain intervalle
      // plutôt que de faire apparaître un zombie dans un mur ou une pente.
      if (pool.length === 0) return;
      const point = pool[Math.floor(Math.random() * pool.length)];
      this.spawnAt(point.x, point.z, countInWave);
      return;
    }

    // Comportement historique de l’arène, conservé à l’identique pour les
    // tests de collisions et de vagues.
    for (let attempt = 0; attempt < 12; attempt++) {
      const angle = Math.random() * Math.PI * 2;
      const radius = minDist + Math.random() * 6;
      const x = THREE.MathUtils.clamp(player.position.x + Math.cos(angle) * radius, -17, 17);
      const z = THREE.MathUtils.clamp(player.position.z + Math.sin(angle) * radius, -17, 17);
      const d = Math.hypot(x - player.position.x, z - player.position.z);
      if (d >= minDist) {
        this.spawnAt(x, z, countInWave);
        return;
      }
    }
  }

  /**
   * Remonte la hiérarchie parente pour retrouver le zombie touché et la
   * zone de hitbox (tête / torse / jambes) — pilote les multiplicateurs
   * de dégâts et le feedback headshot.
   */
  findHit(object: THREE.Object3D | null): { zombie: Zombie; zone: HitZoneName } | null {
    let o: THREE.Object3D | null = object;
    let zone: HitZoneName = 'torso';
    while (o) {
      if (o.userData.zone) zone = o.userData.zone as HitZoneName;
      if (o.userData.zombieIndex !== undefined) {
        const zombie = this.zombies[o.userData.zombieIndex as number] ?? null;
        return zombie ? { zombie, zone } : null;
      }
      o = o.parent;
    }
    return null;
  }

  /** @returns true si ce coup tue le zombie. */
  /**
   * @param dirX/dirZ direction du tir (XZ) : pilote la chute et le recul.
   * @param remote true si le coup vient du joueur distant (co-op hôte) :
   *   le score du kill est alors crédité au client via onKill.
   * @returns true si ce coup tue le zombie.
   */
  hit(z: Zombie, damage: number, dirX = 0, dirZ = 0, remote = false): boolean {
    if (z.state === 'dead') return false;
    z.hp -= damage;
    if (z.hp <= 0) {
      z.state = 'dead';
      z.deathElapsed = 0;
      z.root.position.y = z.groundY; // mort pendant le spawn : on snap au sol
      // Direction de chute = direction du tir (le zombie tombe en s'éloignant
      // du tireur) ; repli sur +Z si la direction est nulle (debug).
      z.deathDir.set(dirX, dirZ);
      if (z.deathDir.lengthSq() < 1e-6) z.deathDir.set(0, 1);
      z.deathDir.normalize();
      // Cadavre visible : durée du clip (accéléré ×1,35 pour du poids) + 2,5 s
      const deathAction = z.actions[z.config.clips.death];
      const clipDur = deathAction ? deathAction.getClip().duration / 1.35 : 2.2;
      z.deathTimer = clipDur + 2.5;
      this.play(z, z.config.clips.death, true);
      if (deathAction) deathAction.timeScale = 1.35;
      // Le cadavre ne doit plus bloque les tirs (hitbox désactivée)
      z.root.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).raycast = () => {};
      });
      this.callbacks.onKill(z.config.score, remote);
      return true;
    }
    // Stagger bref + recul d'impact : l'anim Hit interrompt la poursuite
    z.state = 'stagger';
    z.staggerTimer = 0.45;
    z.knockback.set(dirX, dirZ);
    if (z.knockback.lengthSq() > 1e-6) z.knockback.normalize().multiplyScalar(3);
    else z.knockback.set(0, 0);
    this.play(z, z.config.clips.hit, true);
    return false;
  }

  /** Spawn de debug (tests headless) — ne compte pas dans la vague. */
  debugSpawn(x: number, z: number): number {
    return this.spawnAt(x, z, false);
  }

  /** Tue tous les zombies vivants (tests headless : enchaîner les vagues). */
  debugKillAll(): void {
    for (const z of this.zombies) {
      if (z.state !== 'dead') this.hit(z, 99999);
    }
  }

  /**
   * Co-op hôte (phase 8) : état répliqué des zombies pour le client.
   * Identifiants stables (id), positions arrondies pour compacter les
   * messages BroadcastChannel envoyés 10 fois par seconde. `anim` réplique
   * le nom du clip courant (phase 8 robustesse) : le client rejouera le
   * même clip sur son clone skinné du GLB.
   */
  getReplicationState(): {
    id: number;
    x: number;
    y: number;
    z: number;
    yaw: number;
    state: ZombieState;
    hp: number;
    anim: string | null;
  }[] {
    return this.zombies.map((z) => ({
      id: z.id,
      x: +z.root.position.x.toFixed(2),
      y: +z.root.position.y.toFixed(2),
      z: +z.root.position.z.toFixed(2),
      yaw: +z.root.rotation.y.toFixed(3),
      state: z.state,
      hp: +z.hp.toFixed(1),
      anim: z.current,
    }));
  }

  /**
   * Co-op hôte (phase 8) : résout un tir reçu du client contre les VRAIS
   * zombies simulés ici — l'hôte reste autoritaire sur les dégâts (zone
   * touchée et multiplicateur inclus). Le client ne fait que du cosmétique
   * en local ; le résultat lui revient par les snapshots.
   *
   * @returns le point d'impact (pour le traceur cosmétique côté hôte) et
   *   si le coup a tué.
   */
  resolveRemoteShot(
    origin: THREE.Vector3,
    dir: THREE.Vector3,
    damage: number,
  ): { endPoint: THREE.Vector3; killed: boolean } {
    this.remoteRaycaster.set(origin, dir);
    this.remoteRaycaster.far = 120;
    const hits = this.remoteRaycaster.intersectObjects(
      [...this.level.shootables, this.group],
      true,
    );
    let endPoint = origin.clone().addScaledVector(dir, 80);
    let killed = false;
    if (hits.length > 0) {
      const hit = hits[0];
      endPoint = hit.point.clone();
      const info = this.findHit(hit.object);
      if (info) {
        const mult = info.zombie.config.hitZones[info.zone].multiplier;
        killed = this.hit(info.zombie, damage * mult, dir.x, dir.z, true);
      }
    }
    return { endPoint, killed };
  }

  /** État de debug (tests headless). */
  getDebugState(player?: Player): Record<string, unknown> {
    return {
      count: this.zombies.length,
      nav: this.nav.stats,
      wave: this.wave,
      waveActive: this.waveActive,
      healthBonus: +this.healthBonus.toFixed(3),
      waveTotal: this.waveTotal,
      spawnedInWave: this.spawnedInWave,
      remaining: this.remainingInWave,
      zombies: this.zombies.map((z) => ({
        state: z.state,
        hp: +z.hp.toFixed(1),
        x: +z.root.position.x.toFixed(2),
        y: +z.root.position.y.toFixed(2),
        z: +z.root.position.z.toFixed(2),
        groundY: +z.groundY.toFixed(2),
        path: z.path ? z.path.length : 0,
        waypoint: z.pathIndex,
        los: z.losCached,
        lod: z.lodActive,
        dist: player
          ? +Math.hypot(
              z.root.position.x - player.position.x,
              z.root.position.z - player.position.z,
            ).toFixed(2)
          : null,
      })),
    };
  }
}
