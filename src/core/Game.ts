import * as THREE from 'three/webgpu';
import { Input } from './Input';
import { PostFX } from './PostFX';
import { DayNightCycle, DayNightMode, NIGHT_HP_BONUS } from './DayNight';
import { Level } from '../world/Level';
import { RomaniarguesLevel, loadRomaniarguesData, RomaniarguesData } from '../world/RomaniarguesLevel';
import { Player } from '../player/Player';
import { Weapon } from '../weapon/Weapon';
import { Arsenal } from '../weapon/Arsenal';
import { Effects } from '../weapon/Effects';
import { Targets } from '../game/Targets';
import { ZombieManager } from '../game/ZombieManager';
import { ZOMBIES, waveParams } from '../game/ZombieConfig';
import { Pickups } from '../game/Pickups';
import { AudioEngine } from '../audio/AudioEngine';
import { Hud } from '../ui/Hud';
import { GameAssets } from '../world/assets';

type GameState = 'menu' | 'playing' | 'paused' | 'dead';

export type MapId = 'arena' | 'romaniargues';

export interface GameOptions {
  mapId?: MapId;
}

/** Répit entre deux vagues (secondes). */
const WAVE_INTERMISSION = 5;

/**
 * Orchestrateur de la démo : WebGPURenderer (fallback WebGL2 automatique),
 * éclairage HDRI, post-processing TSL (GTAO, bloom, vignette, MSAA) et
 * boucle de jeu à états (menu / playing / paused / ended).
 */
export class Game {
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly timer = new THREE.Timer();
  private readonly postfx: PostFX;

  private readonly input: Input;
  private readonly level: Level;
  private readonly player: Player;
  private readonly zombies: ZombieManager;
  private readonly arsenal: Arsenal;
  private readonly pickups: Pickups;
  private readonly effects: Effects;
  private readonly targets: Targets;
  private readonly audio = new AudioEngine();
  private readonly hud = new Hud();
  private readonly dayNight: DayNightCycle;

  private state: GameState = 'menu';
  private score = 0;
  private elapsed = 0;

  /** Arme active de l'arsenal (raccourci pour le debug et les tests). */
  private get weapon(): Weapon {
    return this.arsenal.active;
  }

  /** Boucle de vagues (survival, phase 2). */
  private wave = 1;
  private wavePhase: 'active' | 'intermission' = 'active';
  private intermissionTimer = 0;

  /** Accélérateur de temps pour les tests headless (×1 en jeu normal). */
  debugTimeScale = 1;

  /**
   * Factory async : crée le WebGPURenderer (qui bascule automatiquement
   * sur WebGL2 si WebGPU n'est pas disponible), l'initialise, puis
   * construit le jeu.
   */
  static async create(
    canvas: HTMLCanvasElement,
    assets: GameAssets,
    options: GameOptions = {},
  ): Promise<Game> {
    const mapId = options.mapId ?? 'arena';
    const mapData = mapId === 'romaniargues' ? await loadRomaniarguesData() : null;
    // ?renderer=webgl force le repli WebGL2 (tests headless, GPU WebGPU
    // défaillant) ; par défaut WebGPU est tenté puis WebGL2 en secours.
    const forceWebGL = new URLSearchParams(window.location.search).get('renderer') === 'webgl';
    const renderer = new THREE.WebGPURenderer({
      canvas,
      // pas d'antialias ici : le sample count du renderer est hérité par
      // les PassNode (conflit avec le TRAA) — l'AA est assuré par le TRAA
      powerPreference: 'high-performance',
      forceWebGL,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    // L'exposition est fixée dans le constructeur depuis level.ambience
    // (valeurs par map, pilotées ensuite par le cycle jour/nuit).

    await renderer.init();

    const isWebGPU = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend;
    console.info(`[FPS] Backend de rendu : ${isWebGPU ? 'WebGPU' : 'WebGL2 (fallback)'}`);

    return new Game(canvas, renderer, assets, mapId, mapData);
  }

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly renderer: THREE.WebGPURenderer,
    assets: GameAssets,
    private readonly mapId: MapId,
    mapData: RomaniarguesData | null,
  ) {
    // HDRI réel : ciel visible + environnement PBR. Le node system du
    // WebGPURenderer applique le PMREM automatiquement (pmremTexture) —
    // ne PAS pré-filtrer soi-même, sinon double PMREM = environnement noir.
    this.scene.environment = assets.hdri;
    this.scene.background = assets.hdri;

    this.camera = new THREE.PerspectiveCamera(
      75,
      window.innerWidth / window.innerHeight,
      0.05,
      this.mapId === 'romaniargues' ? 900 : 150,
    );
    this.scene.add(this.camera);

    // Light rig dédié au viewmodel (layer 1 = arme uniquement) : key chaude,
    // rim froide, fill doux. Le niveau (layer 0) n'est pas affecté.
    const keyLight = new THREE.DirectionalLight(0xfff0dd, 3.2);
    keyLight.position.set(-0.6, 0.9, 0.6);
    keyLight.target.position.set(0, 0, -1);
    keyLight.layers.set(1);
    this.camera.add(keyLight);
    this.camera.add(keyLight.target);

    const rimLight = new THREE.DirectionalLight(0xbfd4ff, 1.8);
    rimLight.position.set(0.9, 0.4, -0.8);
    rimLight.target.position.set(0, 0, -1);
    rimLight.layers.set(1);
    this.camera.add(rimLight);
    this.camera.add(rimLight.target);

    const fillLight = new THREE.PointLight(0xfff4e6, 1.8, 3, 2);
    fillLight.position.set(0.25, 0.1, 0.3);
    fillLight.layers.set(1);
    this.camera.add(fillLight);

    this.camera.layers.enable(1);

    this.input = new Input(canvas);
    if (this.mapId === 'romaniargues' && !mapData) {
      throw new Error('Données Romaniargues manquantes');
    }
    this.level = this.mapId === 'romaniargues'
      ? new RomaniarguesLevel(this.scene, assets, mapData!)
      : new Level(this.scene, assets);
    // Ambiance « plein jour » de la map (fog, HDRI, exposition) : les
    // constantes par map vivent dans level.ambience et sont ensuite
    // pilotées par le cycle jour/nuit (DayNightCycle).
    const amb = this.level.ambience;
    this.scene.fog = new THREE.Fog(amb.fogDay.color, amb.fogDay.near, amb.fogDay.far);
    this.scene.environmentIntensity = amb.envDay;
    this.renderer.toneMappingExposure = amb.exposureDay;
    this.effects = new Effects(this.scene, this.camera);
    this.targets = new Targets(
      this.scene,
      this.effects,
      this.audio,
      (pts) => this.addScore(pts),
      assets,
      this.level,
    );
    this.player = new Player(this.camera, this.input, this.level);
    this.zombies = new ZombieManager(this.scene, this.level, assets, ZOMBIES.infected, this.effects, {
      onPlayerDamage: (amount) => {
        if (this.state !== 'playing') return;
        this.player.takeDamage(amount);
        this.hud.damageFlash();
      },
      onKill: (points) => this.addScore(points),
      onWaveCleared: (wave) => this.handleWaveCleared(wave),
    });
    // Arsenal (phase 5) : une Weapon par entrée de WEAPONS + mêlée.
    this.arsenal = new Arsenal(
      this.camera,
      this.input,
      this.player,
      this.level,
      this.targets,
      this.zombies,
      this.effects,
      this.audio,
      this.hud,
      assets,
    );
    this.pickups = new Pickups(this.scene, assets, {
      onAmmo: (amount) => this.arsenal.addReserve(amount),
      onHealth: (amount) => this.player.heal(amount),
    }, this.level);

    // Post-processing TSL : GTAO + bloom + vignette + MSAA
    this.postfx = new PostFX(this.renderer, this.scene, this.camera);

    // Cycle jour/nuit (phase 7) : horloge 14 min, ambiance progressive,
    // option auto / toujours jour / toujours nuit (persistée).
    this.dayNight = new DayNightCycle(this.renderer, this.scene, this.level);
    this.hud.onDayNightMode((mode) => this.setDayNightMode(mode));
    this.hud.setDayNightMode(this.dayNight.mode);
    this.hud.setClock(this.dayNight.clockLabel());

    this.timer.connect(document);

    this.input.onLockChange = (locked) => this.handleLockChange(locked);
    this.input.onLockError = () => this.handleLockError();
    this.hud.onButton(() => this.handleButton());
    window.addEventListener('resize', () => this.onResize());

    // Caméra de présentation pour le menu. L’arène garde son cadrage
    // historique ; Romaniargues utilise son point de départ réel.
    if (this.mapId === 'romaniargues') {
      const center = this.level.targetCenter;
      const cameraX = center.x + 70;
      const cameraZ = center.z + 85;
      const cameraY = Math.max(
        center.y + 48,
        this.level.getGroundHeight(cameraX, cameraZ) + 22,
      );
      this.camera.position.set(cameraX, cameraY, cameraZ);
      this.camera.lookAt(center.x, center.y + 2, center.z);
    } else {
      this.camera.position.set(0, 2.4, 16);
      this.camera.lookAt(0, 1.2, -4);
    }

    this.hud.showOverlay(
      this.mapId === 'romaniargues' ? 'ROMANIARGUES' : 'FPS PHOTORÉALISTE',
      this.mapId === 'romaniargues'
        ? '800 × 800 m · OSM + IGN · prototype graybox · survival zombie'
        : 'WebGPU · GTAO · PBR scanné · HDRI · survival zombie',
      'CLIQUE POUR JOUER',
    );
    this.hud.setScore(0);
    this.hud.setWave(1, waveParams(1).total);

    this.renderer.setAnimationLoop(() => this.loop());
  }

  private loop(): void {
    this.timer.update();
    const dt = Math.min(this.timer.getDelta(), 0.05) * this.debugTimeScale;
    this.elapsed += dt;

    // Cycle jour/nuit : horloge (en jeu, mode auto) + fondu d'ambiance.
    this.dayNight.update(dt, this.state === 'playing');
    // Danger nocturne : bonus de PV des zombies interpolé par le facteur nuit.
    this.zombies.healthBonus = 1 + NIGHT_HP_BONUS * this.dayNight.nightFactor;
    this.hud.setClock(this.dayNight.clockLabel());

    if (this.state === 'playing') {
      this.player.update(dt);
      this.zombies.update(dt, this.player);
      this.arsenal.update(dt, true);
      this.pickups.update(dt, this.elapsed, this.player);
      // Sync santé à chaque frame (écriture DOM cachée dans Hud) : quelle
      // que soit la source de dégâts, la barre reste à jour.
      this.hud.setHealth(this.player.health, this.player.maxHealth);

      // --- Boucle de vagues ---
      if (this.wavePhase === 'active') {
        this.hud.setWave(this.wave, this.zombies.remainingInWave);
      } else {
        this.intermissionTimer -= dt;
        this.hud.setWaveIntermission(this.wave + 1, this.intermissionTimer);
        if (this.intermissionTimer <= 0) this.startNextWave();
      }

      if (!this.player.alive) this.onPlayerDeath();
    } else {
      this.arsenal.update(dt, false);
    }

    this.arsenal.setGameVisible(this.state === 'playing' || this.state === 'paused');
    this.targets.update(dt, this.elapsed);
    this.effects.update(dt);
    this.postfx.render();
  }

  private handleLockChange(locked: boolean): void {
    if (locked) {
      if (this.state === 'paused') {
        this.state = 'playing';
        this.hud.hideOverlay();
        this.hud.showHud(true);
      }
    } else if (this.state === 'playing') {
      this.state = 'paused';
      this.hud.showOverlay(
        'PAUSE',
        'La partie est en pause. Ta souris est libérée — Échap la capture à nouveau en jeu.',
        'CLIQUER POUR REPRENDRE',
      );
    }
  }

  private handleLockError(): void {
    if (this.state === 'playing') {
      this.state = 'paused';
      this.hud.showOverlay(
        'CAPTURE SOURIS REFUSÉE',
        'Le navigateur a bloqué la capture du pointeur. Réessayez.',
        'CLIQUER POUR REPRENDRE',
      );
    }
  }

  private handleButton(): void {
    this.audio.ensure();
    if (this.state === 'menu' || this.state === 'dead') {
      this.startGame();
    } else if (this.state === 'paused') {
      this.input.requestLock();
    }
  }

  /** Option jour/nuit du menu/pause (auto / toujours jour / toujours nuit). */
  private setDayNightMode(mode: DayNightMode): void {
    this.dayNight.setMode(mode);
    this.hud.setDayNightMode(mode);
  }

  private startGame(): void {
    this.score = 0;
    this.hud.setScore(0);
    this.player.reset();
    this.hud.setHealth(this.player.health, this.player.maxHealth);
    this.arsenal.reset();
    this.targets.reset();
    this.zombies.reset();
    this.pickups.reset();
    this.wave = 1;
    this.wavePhase = 'active';
    this.zombies.startWave(1);
    this.hud.setWave(1, this.zombies.remainingInWave);
    this.state = 'playing';
    this.hud.hideOverlay();
    this.hud.showHud(true);
    this.input.requestLock();
  }

  /** Vague terminée : bonus de score + répit avant la suivante. */
  private handleWaveCleared(wave: number): void {
    this.addScore(wave * 50); // bonus de vague
    this.wavePhase = 'intermission';
    this.intermissionTimer = WAVE_INTERMISSION;
  }

  private startNextWave(): void {
    this.wave++;
    this.wavePhase = 'active';
    this.zombies.startWave(this.wave);
    this.hud.setWave(this.wave, this.zombies.remainingInWave);
  }

  /** Mort du joueur (survival) : overlay dédié, la partie est perdue. */
  private onPlayerDeath(): void {
    this.state = 'dead';
    if (document.pointerLockElement) document.exitPointerLock();
    this.hud.showHud(false);
    this.hud.showOverlay(
      'VOUS ÊTES MORT',
      `Vague atteinte : ${this.wave} · Score final : ${this.score} points`,
      'REJOUER',
    );
  }

  private addScore(points: number): void {
    this.score += points;
    this.hud.setScore(this.score);
  }

  private onResize(): void {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  }

  /** État de debug (tests headless, debugging) — exposé via window.__game. */
  getDebugState(): Record<string, unknown> {
    const p = this.player.position;
    const v = this.player.velocity;
    return {
      state: this.state,
      score: this.score,
      wave: this.wave,
      wavePhase: this.wavePhase,
      intermissionTimer: +this.intermissionTimer.toFixed(2),
      elapsed: +this.elapsed.toFixed(2),
      daynight: this.dayNight.getDebugState(),
      keys: [...this.input.keys],
      locked: this.input.locked,
      map: {
        id: this.mapId,
        name: this.level.displayName,
        bounds: this.level.bounds,
        buildings: this.level instanceof RomaniarguesLevel ? this.level.buildingCount : 0,
        spawnPoints: this.level.spawnPoints.length,
        pickupPoints: this.level.pickupPoints.length,
      },
      player: {
        x: +p.x.toFixed(3),
        y: +p.y.toFixed(3),
        groundY: +this.level.getGroundHeight(p.x, p.z).toFixed(3),
        supportY: +this.player.supportHeight.toFixed(3),
        z: +p.z.toFixed(3),
        vx: +v.x.toFixed(3),
        vy: +v.y.toFixed(3),
        vz: +v.z.toFixed(3),
        onGround: this.player.onGround,
        yaw: +this.player.yaw.toFixed(3),
        pitch: +this.player.pitch.toFixed(3),
        health: this.player.health,
        alive: this.player.alive,
      },
      weapon: this.weapon.getDebugState(),
      arsenal: this.arsenal.getDebugState(),
      zombies: this.zombies.getDebugState(this.player),
      pickups: this.pickups.getDebugState(),
    };
  }

  /** Tue tous les zombies vivants (tests headless : enchaîner les vagues). */
  debugKillAllZombies(): void {
    this.zombies.debugKillAll();
  }

  /** Spawn de debug d'un zombie (tests headless). */
  debugSpawnZombie(x: number, z: number): void {
    this.zombies.debugSpawn(x, z);
  }

  /** Tir unique de debug (tests headless) — passe par le vrai shoot(). */
  debugFireOnce(): void {
    this.weapon.debugFireOnce();
  }

  /** Gèle/dégèle les zombies (tests headless déterministes). */
  debugFreezeZombies(v: boolean): void {
    this.zombies.debugFreeze = v;
  }

  /** Accélère le temps de jeu (tests headless : rendu software très lent). */
  debugSetTimeScale(v: number): void {
    this.debugTimeScale = Math.max(0.1, Math.min(v, 20));
  }

  /**
   * Fixe l'heure du cycle jour/nuit (0–24 h) et applique aussitôt
   * l'ambiance correspondante (tests headless déterministes).
   */
  debugSetTimeOfDay(hours: number): void {
    this.dayNight.debugSetTimeOfDay(hours);
    // Bonus de PV nocturne resynchronisé tout de suite (sinon il ne
    // suivrait qu'à la frame suivante : tests non déterministes).
    this.zombies.healthBonus = 1 + NIGHT_HP_BONUS * this.dayNight.nightFactor;
    this.hud.setClock(this.dayNight.clockLabel());
  }

  /** Force la nuit (true) ou le jour (false) aussitôt (tests headless). */
  debugSetNight(night: boolean): void {
    this.dayNight.debugSetNight(night);
    this.zombies.healthBonus = 1 + NIGHT_HP_BONUS * this.dayNight.nightFactor;
    this.hud.setClock(this.dayNight.clockLabel());
  }

  /**
   * Vise un point du monde (tests headless) : ajuste yaw/pitch du joueur
   * pour que la caméra regarde (x, y, z).
   */
  debugAimAt(x: number, y: number, z: number): void {
    // Origine = position du joueur + hauteur des yeux, PAS la caméra : celle-ci
    // n'est resynchronisée qu'à la frame suivante, si bien qu'un
    // debugTeleport() suivi immédiatement d'un debugAimAt() visait depuis
    // l'ancienne position (tests qui marchaient dans la mauvaise direction).
    const origin = new THREE.Vector3(
      this.player.position.x,
      this.player.position.y + this.player.eyeHeight,
      this.player.position.z,
    );
    const dx = x - origin.x;
    const dy = y - origin.y;
    const dz = z - origin.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    this.player.pitch = Math.asin(THREE.MathUtils.clamp(dy / len, -1, 1));
    this.player.yaw = Math.atan2(-dx, -dz);
  }

  /**
   * Téléportation de debug (tests headless uniquement) : place le joueur
   * à (x, y, z), annule sa vélocité et optionnellement son yaw.
   */
  debugTeleport(x: number, y: number, z: number, yaw?: number): void {
    this.player.position.set(x, y, z);
    this.player.velocity.set(0, 0, 0);
    if (yaw !== undefined) this.player.yaw = yaw;
    // Resynchronise la caméra tout de suite : les tests enchaînent
    // téléportation, visée et captures sans attendre une frame.
    this.camera.position.set(x, y + this.player.eyeHeight, z);
    this.camera.rotation.set(this.player.pitch, this.player.yaw, 0);
    this.camera.updateMatrixWorld(true);
  }
}
