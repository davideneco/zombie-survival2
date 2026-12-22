import type { Node } from 'three/webgpu';

/**
 * Augmentation de types : la constante TSL `velocity` est bien exportée
 * au runtime par three/tsl (build three.tsl.js) mais n'est pas
 * ré-exportée dans les déclarations @types/three 0.188
 * (seule la classe VelocityNode l'est).
 */
declare module 'three/tsl' {
  export const velocity: Node<'vec2'>;
}
