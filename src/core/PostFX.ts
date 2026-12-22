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
  velocity,
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';

/**
 * Post-processing TSL (WebGPU + fallback WebGL2 automatique) :
 *
 * 1. pre-pass MRT : normales view-space + vélocité (GTAO et TRAA)
 * 2. passe scène sans MSAA — l'anti-aliasing est assuré par le TRAA
 * 3. TRAA (TRAANode) : anti-aliasing temporel + débruitage temporel
 *    du GTAO (useTemporalFiltering)
 * 4. GTAO injecté dans le terme indirect des matériaux via
 *    `builtinAOContext` — occlusion physiquement correcte
 * 5. bloom subtil + vignette cinématographique par-dessus le résultat TRAA
 *
 * Tone mapping ACES + sRGB appliqués par le RenderPipeline
 * (outputColorTransform). Diagnostic : ?ao=off, ?ao=only.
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

    // --- Pre-pass MRT : normales view-space + vélocité ---
    const prePass = pass(scene, camera);
    prePass.transparent = false;
    prePass.options.samples = 0; // pas de MSAA : le TRAA copie le depth 1:1
    prePass.setMRT(
      mrt({
        output: packNormalToRGB(normalView),
        velocity: velocity,
      }),
    );

    const prePassNormal = sample((uv) =>
      unpackRGBToNormal(prePass.getTextureNode().sample(uv)),
    );
    const prePassDepth = prePass.getTextureNode('depth');
    const prePassVelocity = prePass.getTextureNode('velocity');

    // Optimisation bande passante : vélocité en RG 16 bits (exemple officiel)
    const velocityTexture = prePass.getTexture('velocity');
    velocityTexture.type = THREE.HalfFloatType;
    velocityTexture.format = THREE.RGFormat;

    // --- Passe scène : pas de MSAA, le TRAA s'en charge ---
    const scenePass = pass(scene, camera);
    scenePass.options.samples = 0;
    const sceneColor = scenePass.getTextureNode('output');

    // --- TRAA : anti-aliasing temporel ---
    const traaPass = traa(scenePass, prePassDepth, prePassVelocity, camera);
    traaPass.useSubpixelCorrection = false;

    // --- GTAO avec filtrage temporel (débruité par le TRAA) ---
    const aoPass = ao(prePassDepth, prePassNormal, camera);
    aoPass.resolutionScale = 0.5;
    aoPass.radius.value = 0.5;
    aoPass.thickness.value = 1.0;
    aoPass.scale.value = 2.0;
    aoPass.samples.value = 16;
    aoPass.useTemporalFiltering = aoMode === 'on';

    const aoSample = aoPass.getTextureNode().sample(screenUV).r;

    if (aoMode === 'only') {
      // Diagnostic : affiche le buffer AO brut
      this.pipeline.outputNode = vec4(vec3(aoSample), 1);
      return;
    }

    if (aoMode === 'on') {
      // Injection de l'AO dans l'éclairage indirect des matériaux
      scenePass.contextNode = builtinAOContext(aoSample);
    }

    // --- Bloom subtil + vignette par-dessus le résultat TRAA ---
    const bloomPass = bloom(sceneColor, 0.3, 0.4, 0.85);

    const centered = screenUV.sub(vec2(0.5, 0.5));
    const vignette = clamp(float(1.0).sub(centered.dot(centered).mul(1.1)), 0.0, 1.0);

    this.pipeline.outputNode = traaPass.add(bloomPass).mul(vignette);
  }

  render(): void {
    this.pipeline.render();
  }
}
