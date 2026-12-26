import * as THREE from 'three/webgpu';
import { PBRSet, enhanceWeaponMaterials } from '../world/assets';
import { boxProjectUV } from '../world/geometry';
import type { ProceduralModelId } from './WeaponConfig';

/**
 * Modèles d'armes procéduraux (phase 5 « arsenal »).
 *
 * Aucun autre GLB d'arme n'est disponible et aucun asset n'est télécharge :
 * le pistolet et le couteau sont construits ici, en groupes de boîtes /
 * cylindres à l'échelle réelle (mètres), puis habillés avec les MÊMES
 * matériaux que le GLB du M4 (enhanceWeaponMaterials, assets.ts) : il suffit
 * de nomme les matériaux placeholder « Primary » / « Secondary » /
 * « Highlight » / « Blade ».
 *
 * Conventions partagées avec le WeaponRig :
 * - canon/lame vers -Z, +Y vers le haut (l'axe le plus long du pistolet est
 *   déjà Z : le rig ne le réoriente pas, il ne fait que normaliser l'échelle
 *   et centrer sur la bounding box) ;
 * - pièces animables nommées pour le rig générique : « bolt » (culasse :
 *   cycle au tir et reste ouverte à vide), « mag » (chargeur : timeline de
 *   reload), « barrel » (bouche du canon → position du flash), « trigger ».
 */

/** Matériau placeholder nommé, remplacé par enhanceWeaponMaterials. */
function placeholder(name: string): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial();
  m.name = name;
  return m;
}

interface PartOptions {
  /** Rotation X en radians (inclinaison de la pièce). */
  rx?: number;
}

/** Ajoute une boîte au groupe (position = centre de la boîte). */
function addBox(
  parent: THREE.Object3D,
  name: string,
  matName: string,
  size: [number, number, number],
  pos: [number, number, number],
  opts: PartOptions = {},
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), placeholder(matName));
  mesh.name = name;
  mesh.position.set(...pos);
  if (opts.rx) mesh.rotation.x = opts.rx;
  parent.add(mesh);
  return mesh;
}

/** Ajoute un cylindre au groupe (axe Y par défaut, rx = π/2 → axe Z). */
function addCylinder(
  parent: THREE.Object3D,
  name: string,
  matName: string,
  radiusTop: number,
  radiusBottom: number,
  height: number,
  pos: [number, number, number],
  opts: PartOptions & { segments?: number } = {},
): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(radiusTop, radiusBottom, height, opts.segments ?? 12),
    placeholder(matName),
  );
  mesh.name = name;
  mesh.position.set(...pos);
  if (opts.rx) mesh.rotation.x = opts.rx;
  parent.add(mesh);
  return mesh;
}

/** UV box-projetés (tuile de 12 cm, comme le WeaponRig) pour le détail métal. */
function projectUVs(model: THREE.Group): void {
  model.updateMatrixWorld(true);
  model.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry = mesh.geometry.clone();
    boxProjectUV(mesh.geometry, mesh.matrixWorld, 0.12);
  });
}

/**
 * Pistolet semi-automatique procédural (~22 cm, canon vers -Z).
 * La culasse « bolt » encapsule le canon ; le chargeur « mag » est un groupe
 * (corps + semelle) dans la poignée, incliné comme elle, pour que la timeline
 * de reload générique (chute puis remontée) reste lisible.
 */
export function buildPistolModel(gunMetal: PBRSet): THREE.Group {
  const model = new THREE.Group();
  model.name = 'weapon_pistol_procedural';

  // Culasse (acier bleui) : z ∈ [-0,11 ; 0,08], dessus à y = 0,065.
  addBox(model, 'bolt', 'Primary', [0.028, 0.034, 0.19], [0, 0.048, -0.015]);
  // Canon (métal clair) qui dépasse à l'avant de la culasse → bouche du flash.
  addCylinder(model, 'barrel', 'Highlight', 0.0075, 0.0075, 0.035, [0, 0.048, -0.115], {
    rx: Math.PI / 2,
  });
  // Carcasse sous la culasse.
  addBox(model, 'frame', 'Primary', [0.026, 0.022, 0.15], [0, 0.022, -0.03]);
  // Pontet : montant avant + barre inférieure.
  addBox(model, 'pontet_montant', 'Primary', [0.018, 0.024, 0.005], [0, -0.002, -0.045]);
  addBox(model, 'pontet_barre', 'Primary', [0.018, 0.005, 0.055], [0, -0.016, -0.018]);
  // Détente.
  addBox(model, 'trigger', 'Highlight', [0.006, 0.018, 0.006], [0, -0.004, -0.028], { rx: 0.2 });
  // Poignée (polymère sombre) inclinée vers l'arrière : rotation.x négative =
  // haut vers -Z (même convention que le « canon qui plonge » du Weapon).
  addBox(model, 'grip', 'Grip', [0.03, 0.11, 0.048], [0, -0.037, 0.049], { rx: -0.35 });
  // Chargeur : groupe animé par le reload (corps dans la poignée + semelle
  // qui dépasse en dessous pour rendre la chute visible).
  const mag = new THREE.Group();
  mag.name = 'mag';
  mag.position.set(0, -0.042, 0.052);
  mag.rotation.x = -0.35;
  addBox(mag, 'corps', 'Grip', [0.022, 0.1, 0.036], [0, 0, 0]);
  addBox(mag, 'semelle', 'Highlight', [0.028, 0.01, 0.042], [0, -0.055, 0]);
  model.add(mag);
  // Organes de visée (noms français : ne matchent aucune pièce du rig).
  addBox(model, 'hausse', 'Highlight', [0.02, 0.006, 0.008], [0, 0.068, 0.06]);
  addBox(model, 'guidon', 'Highlight', [0.004, 0.007, 0.006], [0, 0.0685, -0.1]);

  enhanceWeaponMaterials(model, gunMetal);
  // Pas de projectUVs ici : le WeaponRig re-projette les UV dans l'espace
  // normalisé du viewmodel (étape 6), ce qui écrase tout calcul préalable.
  return model;
}

/**
 * Couteau procédural (lame + garde + poignée, ~23 cm, lame vers -Z).
 * La lame est un cylindre 4 segments aplati : section en losange = profil de
 * lame, rayon dégressif = pointe. Hors WeaponRig (pas de normalisation) :
 * construit directement à l'échelle du viewmodel.
 */
export function buildKnifeModel(gunMetal: PBRSet): THREE.Group {
  const model = new THREE.Group();
  model.name = 'knife_procedural';

  // Lame : cône 4 segments couché le long de -Z (petit rayon = pointe),
  // pivoté de 45° puis aplati en X pour un profil de lame. Assez large pour
  // rester lisible à l'écran pendant le balayage du coup.
  const bladeGeo = new THREE.CylinderGeometry(0.005, 0.018, 0.17, 4);
  bladeGeo.rotateY(Math.PI / 4);
  bladeGeo.rotateX(-Math.PI / 2);
  const blade = new THREE.Mesh(bladeGeo, placeholder('Blade'));
  blade.name = 'lame';
  blade.scale.x = 0.22;
  blade.position.set(0, 0, -0.085);
  model.add(blade);
  // Garde (perpendiculaire à la lame).
  addBox(model, 'garde', 'Primary', [0.014, 0.05, 0.01], [0, 0, 0.008]);
  // Poignée (polymère sombre) + pommeau.
  addCylinder(model, 'poignee', 'Grip', 0.012, 0.014, 0.1, [0, 0, 0.065], {
    rx: Math.PI / 2,
    segments: 10,
  });
  addCylinder(model, 'pommeau', 'Primary', 0.016, 0.016, 0.012, [0, 0, 0.118], {
    rx: Math.PI / 2,
    segments: 10,
  });

  enhanceWeaponMaterials(model, gunMetal);
  projectUVs(model);
  return model;
}

/** Fabrique data-driven : associe l'id « procedural » de la config à son builder. */
export function buildProceduralWeaponModel(
  id: ProceduralModelId,
  gunMetal: PBRSet,
): THREE.Group {
  switch (id) {
    case 'pistol':
      return buildPistolModel(gunMetal);
  }
}
