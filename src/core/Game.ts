import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { Input } from './Input';
import { Level } from '../world/Level';
import { Player } from '../player/Player';
import { Weapon } from '../weapon/Weapon';
import { Effects } from '../weapon/Effects';
import { Targets } from '../game/Targets';
import { AudioEngine } from '../audio/AudioEngine';
import { Hud } from '../ui/Hud';

type GameState = 'menu' | 'playing' | 'paused' | 'ended';

const ROUND_DURATION = 60;

/**
 * Orchestrateur de la démo : renderer (PBR, ombres PCF douces,
 * tone mapping ACES, environnement PMREM), boucle de jeu à états
 * (menu / playing / paused / ended) et câblage de tous les systèmes.
 */
export class Game {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly clock = new THREE.Clock();

  private readonly input: Input;
  private readonly level: Level;
  private readonly player: Player;
  private readonly weapon: Weapon;
  private readonly effects: Effects;
  private readonly targets: Targets;
  private readonly audio = new AudioEngine();
  private readonly hud = new Hud();

  private state: GameState = 'menu';
  private score = 0;
  private timeLeft = ROUND_DURATION;
  private elapsed = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.scene.background = new THREE.Color(0x8d99ae);
    this.scene.fog = new THREE.Fog(0x8d99ae, 45, 95);

    this.camera = new THREE.PerspectiveCamera(
      75,
      window.innerWidth / window.innerHeight,
      0.05,
      150,
    );
    this.scene.add(this.camera);

    // Environnement PBR : réflexions réalistes sur tous les matériaux métal
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    this.input = new Input(canvas);
    this.level = new Level(this.scene);
    this.effects = new Effects(this.scene);
    this.targets = new Targets(this.scene, this.effects, this.audio, (pts) =>
      this.addScore(pts),
    );
    this.player = new Player(this.camera, this.input, this.level);
    this.weapon = new Weapon(
      this.camera,
      this.input,
      this.player,
      this.level,
      this.targets,
      this.effects,
      this.audio,
      this.hud,
    );

    this.input.onLockChange = (locked) => this.handleLockChange(locked);
    this.input.onLockError = () => this.handleLockError();
    this.hud.onButton(() => this.handleButton());
    window.addEventListener('resize', () => this.onResize());

    // Caméra de présentation pour le menu (vue de l'arène)
    this.camera.position.set(0, 2.4, 16);
    this.camera.lookAt(0, 1.2, -4);

    this.hud.showOverlay(
      'FPS PHOTORÉALISTE',
      'Démo technique — Three.js + TypeScript · PBR, ombres douces, tone mapping ACES',
      'CLIQUE POUR JOUER',
    );
    this.hud.setScore(0);
    this.hud.setTime(this.timeLeft);

    this.renderer.setAnimationLoop(() => this.loop());
  }

  private loop(): void {
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.elapsed += dt;

    if (this.state === 'playing') {
      this.timeLeft -= dt;
      if (this.timeLeft <= 0) {
        this.timeLeft = 0;
        this.endGame();
      }
      this.player.update(dt);
      this.weapon.update(dt, true);
      this.hud.setTime(this.timeLeft);
    } else {
      this.weapon.update(dt, false);
    }

    this.weapon.group.visible = this.state === 'playing' || this.state === 'paused';
    this.targets.update(dt, this.elapsed);
    this.effects.update(dt);
    this.renderer.render(this.scene, this.camera);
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
      this.hud.showOverlay('PAUSE', 'La partie est en pause.', 'CLIQUER POUR REPRENDRE');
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
    if (this.state === 'menu' || this.state === 'ended') {
      this.startGame();
    } else if (this.state === 'paused') {
      this.input.requestLock();
    }
  }

  private startGame(): void {
    this.score = 0;
    this.timeLeft = ROUND_DURATION;
    this.hud.setScore(0);
    this.hud.setTime(this.timeLeft);
    this.player.reset();
    this.weapon.reset();
    this.targets.reset();
    this.state = 'playing';
    this.hud.hideOverlay();
    this.hud.showHud(true);
    this.input.requestLock();
  }

  private endGame(): void {
    this.state = 'ended';
    if (document.pointerLockElement) document.exitPointerLock();
    this.hud.showHud(false);
    this.hud.showOverlay('TEMPS ÉCOULÉ', `Score final : ${this.score} points`, 'REJOUER');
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
}
