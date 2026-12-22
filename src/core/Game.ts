import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { Input } from './Input';
import { Level } from '../world/Level';
import { Player } from '../player/Player';
import { Weapon } from '../weapon/Weapon';
import { Effects } from '../weapon/Effects';
import { Targets } from '../game/Targets';
import { AudioEngine } from '../audio/AudioEngine';
import { Hud } from '../ui/Hud';
import { GameAssets } from '../world/assets';

type GameState = 'menu' | 'playing' | 'paused' | 'ended';

const ROUND_DURATION = 60;

/** Vignette cinématographique légère (appliquée après le tone mapping). */
const VignetteShader = {
  uniforms: {
    tDiffuse: { value: null },
    strength: { value: 0.32 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float strength;
    varying vec2 vUv;
    void main() {
      vec4 texel = texture2D(tDiffuse, vUv);
      vec2 centered = vUv - vec2(0.5);
      float vig = clamp(1.0 - dot(centered, centered) * strength * 4.0, 0.0, 1.0);
      gl_FragColor = vec4(texel.rgb * vig, texel.a);
    }
  `,
};

/**
 * Orchestrateur de la démo : renderer (PBR, ombres PCF douces, tone mapping
 * ACES), éclairage HDRI, post-processing (bloom, vignette, SMAA) et boucle
 * de jeu à états (menu / playing / paused / ended).
 */
export class Game {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly clock = new THREE.Clock();
  private readonly composer: EffectComposer;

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

  constructor(
    private readonly canvas: HTMLCanvasElement,
    assets: GameAssets,
  ) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    // HDRI réel : ciel visible + éclairage/réflexions PBR de la scène
    this.scene.background = assets.hdri;
    this.scene.environment = assets.hdri;
    this.scene.environmentIntensity = 0.85;
    this.scene.fog = new THREE.Fog(0xa9b8c6, 55, 120);

    this.camera = new THREE.PerspectiveCamera(
      75,
      window.innerWidth / window.innerHeight,
      0.05,
      150,
    );
    this.scene.add(this.camera);

    this.input = new Input(canvas);
    this.level = new Level(this.scene, assets);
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
      assets,
    );

    // --- Post-processing ---
    // RenderPass rend en linéaire HDR dans une target ; OutputPass applique
    // le tone mapping ACES + la conversion sRGB en fin de chaîne.
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.composer.addPass(
      new UnrealBloomPass(
        new THREE.Vector2(window.innerWidth, window.innerHeight),
        0.25, // strength — subtil, pour les émissifs et reflets du soleil
        0.5, // radius
        0.9, // threshold (espace linéaire HDR)
      ),
    );
    this.composer.addPass(new OutputPass());
    this.composer.addPass(new ShaderPass(VignetteShader));
    this.composer.addPass(new SMAAPass());
    this.composer.setSize(window.innerWidth, window.innerHeight);

    this.input.onLockChange = (locked) => this.handleLockChange(locked);
    this.input.onLockError = () => this.handleLockError();
    this.hud.onButton(() => this.handleButton());
    window.addEventListener('resize', () => this.onResize());

    // Caméra de présentation pour le menu (vue de l'arène)
    this.camera.position.set(0, 2.4, 16);
    this.camera.lookAt(0, 1.2, -4);

    this.hud.showOverlay(
      'FPS PHOTORÉALISTE',
      'Three.js + TypeScript · PBR scanné, HDRI, bloom, SMAA — assets Poly Haven (CC0)',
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
    this.composer.render(dt);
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
    this.composer.setSize(window.innerWidth, window.innerHeight);
  }
}
