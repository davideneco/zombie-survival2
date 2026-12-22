import * as THREE from 'three/webgpu';
import {
  builtinAOContext,
  clamp,
  float,
  mrt,
  normalView,
  packNormalToRGB,
  pass,
  sample,
  screenUV,
  unpackRGBToNormal,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';

/**
 * Post-processing TSL (fonctionne sur WebGPU ET sur le fallback WebGL2
 * du WebGPURenderer — les nodes sont compilés vers WGSL ou GLSL selon
 * le backend) :
 *
 * 1. pre-pass MRT qui exporte les normales view-space (pour un GTAO précis)
 * 2. passe scène avec MSAA 4x (anti-aliasing)
 * 3. GTAO débruité, injecté dans le terme ambiant des matériaux via
 *    `builtinAOContext` — occlusion physiquement correcte
 * 4. bloom subtil (émissifs, reflets du soleil, flash de bouche)
 * 5. vignette cinématographique
 *
 * Le tone mapping ACES + la conversion sRGB sont appliqués automatiquement
 * par le RenderPipeline (outputColorTransform).
 *
 * Modes de diagnostic via URL : ?ao=off (désactive l'AO), ?ao=only
 * (affiche le buffer AO en niveaux de gris).
 */
export class PostFX {
  private readonly pipeline: THREE.RenderPipeline;

  constructor(
    renderer: THREE.WebGPURenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
  ) {
    this.pipeline = new THREE.RenderPipeline(renderer);

    const params = new URLSearchParams(window.location.search);
    const aoMode = params.get('ao') ?? 'on';

    // --- Pre-pass : normales view-space dans un MRT ---
    const prePass = pass(scene, camera);
    prePass.transparent = false;
    prePass.setMRT(mrt({ output: packNormalToRGB(normalView) }));

    const prePassNormal = sample((uv) =>
      unpackRGBToNormal(prePass.getTextureNode().sample(uv)),
    );
    const prePassDepth = prePass.getTextureNode('depth');

    // --- Passe scène avec MSAA 4x ---
    const scenePass = pass(scene, camera);
    scenePass.options.samples = 4;
    const sceneColor = scenePass.getTextureNode('output');

    // --- GTAO débruité ---
    const aoPass = ao(prePassDepth, prePassNormal, camera);
    aoPass.resolutionScale = 0.5;
    aoPass.radius.value = 0.5;
    aoPass.thickness.value = 1.0;
    aoPass.scale.value = 2.0;
    aoPass.samples.value = 16;

    const aoDenoised = denoise(aoPass.getTextureNode(), {
      depth: prePassDepth,
      normal: prePassNormal,
      camera,
    });
    const aoSample = aoDenoised.getTextureNode().sample(screenUV).r;

    if (aoMode === 'only') {
      // Diagnostic : affiche le buffer AO brut
      this.pipeline.outputNode = vec4(vec3(aoSample), 1);
      return;
    }

    if (aoMode === 'on') {
      // Injection de l'AO dans l'éclairage indirect des matériaux
      scenePass.contextNode = builtinAOContext(aoSample);
    }

    // --- Bloom subtil ---
    const bloomPass = bloom(sceneColor, 0.3, 0.4, 0.85);

    // --- Vignette cinématographique ---
    const centered = screenUV.sub(vec2(0.5, 0.5));
    const vignette = clamp(float(1.0).sub(centered.dot(centered).mul(1.1)), 0.0, 1.0);

    this.pipeline.outputNode = sceneColor.add(bloomPass).mul(vignette);
  }

  render(): void {
    this.pipeline.render();
  }
}
