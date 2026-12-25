import * as THREE from 'three/webgpu';

function createCanvas(size: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D non supporté par ce navigateur');
  return { canvas, ctx };
}

function finish(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Sprite lumineux pour les particules (étincelles, explosions). */
export function sparkTexture(size = 64): THREE.CanvasTexture {
  const { canvas, ctx } = createCanvas(size);
  const c = size / 2;
  const g = ctx.createRadialGradient(c, c, 0, c, c, c);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.3, 'rgba(255,220,150,0.8)');
  g.addColorStop(1, 'rgba(255,150,50,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return finish(canvas);
}

/** Flash de bouche en étoile. */
export function flashTexture(size = 128): THREE.CanvasTexture {
  const { canvas, ctx } = createCanvas(size);
  const c = size / 2;
  const g = ctx.createRadialGradient(c, c, 0, c, c, c);
  g.addColorStop(0, 'rgba(255,255,240,1)');
  g.addColorStop(0.25, 'rgba(255,210,120,0.9)');
  g.addColorStop(1, 'rgba(255,120,30,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  ctx.translate(c, c);
  ctx.fillStyle = 'rgba(255,230,170,0.8)';
  for (let i = 0; i < 6; i++) {
    ctx.rotate(Math.PI / 3);
    ctx.beginPath();
    ctx.moveTo(-3, 0);
    ctx.lineTo(0, -c * 0.9);
    ctx.lineTo(3, 0);
    ctx.fill();
  }
  return finish(canvas);
}

/** PRNG déterministe : les textures procédurales sont identiques d'un run à l'autre. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Albedo de détail pour l'arme (viewmodel) : métal brossé neutre, rayures et
 * usure claire. La teinte finale vient de `material.color` (la texture est
 * multipliée par lui), d'où une base claire et peu contrastée.
 *
 * Le scan Poly Haven `metal_plate_02` est trop rouillé pour une arme : ce
 * détail procédural donne de la matière sans licence ni téléchargement.
 * Tuile de 12 cm, raccordée aux UV box-projetés du WeaponRig.
 */
export function gunmetalTexture(size = 512): THREE.CanvasTexture {
  const { canvas, ctx } = createCanvas(size);
  const rnd = mulberry32(0x5eed);
  ctx.fillStyle = '#c9c9c9';
  ctx.fillRect(0, 0, size, size);

  // Grain fin (bruit par pixel, faible amplitude)
  const img = ctx.getImageData(0, 0, size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (rnd() - 0.5) * 26;
    img.data[i] += n;
    img.data[i + 1] += n;
    img.data[i + 2] += n;
  }
  ctx.putImageData(img, 0, 0);

  // Brossage : fines stries horizontales plus ou moins claires
  for (let i = 0; i < 2600; i++) {
    const y = rnd() * size;
    const x = rnd() * size;
    const len = 8 + rnd() * 90;
    const light = rnd() > 0.5;
    ctx.strokeStyle = light ? `rgba(255,255,255,${0.03 + rnd() * 0.07})` : `rgba(0,0,0,${0.03 + rnd() * 0.08})`;
    ctx.lineWidth = 0.6 + rnd() * 1.2;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + len, y + (rnd() - 0.5) * 1.5);
    ctx.stroke();
  }

  // Rayures et éclats d'usure (arêtes exposées)
  for (let i = 0; i < 90; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const len = 6 + rnd() * 40;
    const a = rnd() * Math.PI;
    ctx.strokeStyle = `rgba(255,255,255,${0.1 + rnd() * 0.25})`;
    ctx.lineWidth = 0.5 + rnd() * 1.1;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
    ctx.stroke();
  }

  // Taches d'oxydation discrètes
  for (let i = 0; i < 60; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const r = 2 + rnd() * 12;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(70,60,52,${0.05 + rnd() * 0.12})`);
    g.addColorStop(1, 'rgba(70,60,52,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  const tex = finish(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}
