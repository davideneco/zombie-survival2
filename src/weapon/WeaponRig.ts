import * as THREE from 'three/webgpu';
import { boxProjectUV } from '../world/geometry';

export interface WeaponRigOptions {
  /** Longueur normalisée du modèle en mètres (viewmodel). */
  targetLength: number;
}

/**
 * Rig d'arme : normalise un modèle GLB (axe le plus long → canon vers
 * -Z, échelle cible, centrage sur la bounding box) et expose les pièces
 * animables trouvées par nom (Mag, Bolt, ChargingHandle, Trigger, Front…)
 * avec leurs positions de repos.
 *
 * Les offsets d'animation sont exprimés en mètres dans l'espace du
 * viewmodel (+Z = vers le tireur, +Y = haut, -Z = vers la bouche) et
 * convertis dans l'espace local du modèle via toLocalOffset() — ainsi
 * les animations sont indépendantes de l'orientation d'origine du GLB.
 *
 * La bouche du canon est calculée depuis la bbox de la pièce "front"
 * (ou du modèle entier) : le flash de bouche suit tout modèle remplacé.
 */
export class WeaponRig {
  readonly root = new THREE.Group();
  readonly model: THREE.Group;
  readonly parts: Record<string, THREE.Object3D> = {};
  readonly restPositions = new Map<THREE.Object3D, THREE.Vector3>();
  readonly muzzlePosition = new THREE.Vector3();

  private readonly normQuatInverse = new THREE.Quaternion();
  private normScale = 1;

  private constructor(model: THREE.Group, opts: WeaponRigOptions) {
    this.model = model;
    this.root.add(model);

    // 1) Orientation : l'axe le plus long devient l'axe du canon (-Z)
    let box = new THREE.Box3().setFromObject(model);
    let size = box.getSize(new THREE.Vector3());
    const longest =
      size.x >= size.y && size.x >= size.z ? 'x' : size.y >= size.z ? 'y' : 'z';
    const q = new THREE.Quaternion();
    if (longest === 'x') q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    else if (longest === 'y') q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    model.quaternion.copy(q);
    this.normQuatInverse.copy(q).invert();
    model.updateMatrixWorld(true);

    // 2) Échelle normalisée
    box = new THREE.Box3().setFromObject(model);
    size = box.getSize(new THREE.Vector3());
    this.normScale = opts.targetLength / Math.max(size.x, size.y, size.z);
    model.scale.setScalar(this.normScale);
    model.updateMatrixWorld(true);

    // 3) Centrage sur l'origine
    box = new THREE.Box3().setFromObject(model);
    const center = box.getCenter(new THREE.Vector3());
    model.position.set(-center.x, -center.y, -center.z);
    model.updateMatrixWorld(true);

    // 4) Pièces animables, trouvées par nom (insensible à la casse)
    model.traverse((o) => {
      const n = o.name.toLowerCase();
      if (/mag/.test(n)) this.parts.mag = o;
      else if (/charginghandle|charge/.test(n)) this.parts.chargingHandle = o;
      else if (/bolt/.test(n)) this.parts.bolt = o;
      else if (/trigger/.test(n)) this.parts.trigger = o;
      else if (/front|barrel|handguard/.test(n)) this.parts.front = o;
    });
    for (const part of Object.values(this.parts)) {
      this.restPositions.set(part, part.position.clone());
    }

    // 5) Bouche du canon : extrémité avant de la pièce "front" (sinon du modèle)
    const muzzleBox = new THREE.Box3().setFromObject(this.parts.front ?? model);
    this.muzzlePosition.set(
      0,
      (muzzleBox.min.y + muzzleBox.max.y) / 2,
      muzzleBox.min.z - 0.01,
    );

    // 6) UV box-projetés pour les textures scannées (le GLB n'a pas d'UV
    // exploitables). Positions transformées dans l'espace du rig (mètres),
    // tuile de 12 cm (rayures lisibles à l'écran). Géométrie clonée pour
    // ne pas muter le prototype.
    this.root.updateMatrixWorld(true);
    model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry = mesh.geometry.clone();
      boxProjectUV(mesh.geometry, mesh.matrixWorld, 0.12);
    });
  }

  static fromModel(model: THREE.Group, opts: WeaponRigOptions): WeaponRig {
    return new WeaponRig(model.clone(true), opts);
  }

  /** Convertit un offset viewmodel (mètres) en offset dans l'espace local du modèle. */
  toLocalOffset(viewOffset: THREE.Vector3): THREE.Vector3 {
    return viewOffset
      .clone()
      .applyQuaternion(this.normQuatInverse)
      .divideScalar(this.normScale);
  }

  /** Applique un offset viewmodel à une pièce (position = repos + offset). */
  setPartOffset(part: THREE.Object3D | undefined, viewOffset: THREE.Vector3): void {
    if (!part) return;
    const rest = this.restPositions.get(part);
    if (!rest) return;
    const local = this.toLocalOffset(viewOffset);
    part.position.set(rest.x + local.x, rest.y + local.y, rest.z + local.z);
  }

  /** Remet toutes les pièces à leur position de repos. */
  resetParts(): void {
    for (const [part, rest] of this.restPositions) {
      part.position.copy(rest);
      part.visible = true;
    }
  }
}
