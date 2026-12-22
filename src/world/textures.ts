import * as THREE from 'three';

function createCanvas(size: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D non supporté par ce navigateur');
  return { canvas, ctx };
}

function finish(canvas: HTMLCanvasElement, repeat = 1, srgb = true): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  tex.anisotropy = 8;
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function addNoise(ctx: CanvasRenderingContext2D, size: number, amplitude: number): void {
  const img = ctx.getImageData(0, 0, size, size);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (Math.random() - 0.5) * amplitude;
    d[i] += n;
    d[i + 1] += n;
    d[i + 2] += n;
  }
  ctx.putImageData(img, 0, 0);
}

/** Béton : albédo avec taches, grain et fissures. */
export function concreteAlbedo(size = 512): THREE.CanvasTexture {
  const { canvas, ctx } = createCanvas(size);
  ctx.fillStyle = '#9a9a9e';
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 60; i++) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    const r = 20 + Math.random() * 90;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    const shade = Math.random() > 0.5 ? '0,0,0' : '255,255,255';
    g.addColorStop(0, `rgba(${shade},${0.03 + Math.random() * 0.05})`);
    g.addColorStop(1, `rgba(${shade},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  addNoise(ctx, size, 26);

  ctx.strokeStyle = 'rgba(30,30,32,0.35)';
  for (let i = 0; i < 7; i++) {
    ctx.lineWidth = 0.6 + Math.random();
    ctx.beginPath();
    let x = Math.random() * size;
    let y = Math.random() * size;
    ctx.moveTo(x, y);
    for (let s = 0; s < 6; s++) {
      x += (Math.random() - 0.5) * 60;
      y += (Math.random() - 0.5) * 60;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  return finish(canvas);
}

/** Bruit gris utilisé comme roughnessMap / bumpMap. */
export function noiseRoughness(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createCanvas(size);
  ctx.fillStyle = '#b8b8b8';
  ctx.fillRect(0, 0, size, size);
  addNoise(ctx, size, 90);
  return finish(canvas, 1, false);
}

/** Métal brossé. */
export function metalAlbedo(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createCanvas(size);
  ctx.fillStyle = '#7d8188';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < size * 2; i++) {
    const y = Math.random() * size;
    ctx.strokeStyle = `rgba(255,255,255,${Math.random() * 0.05})`;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(size, y);
    ctx.stroke();
    ctx.strokeStyle = `rgba(0,0,0,${Math.random() * 0.06})`;
    ctx.beginPath();
    ctx.moveTo(0, y + 1);
    ctx.lineTo(size, y + 1);
    ctx.stroke();
  }
  addNoise(ctx, size, 14);
  return finish(canvas);
}

/** Bois de caisse : planches + veinage. */
export function woodAlbedo(size = 512): THREE.CanvasTexture {
  const { canvas, ctx } = createCanvas(size);
  const planks = 4;
  const ph = size / planks;
  for (let p = 0; p < planks; p++) {
    const tone = 110 + Math.random() * 40;
    ctx.fillStyle = `rgb(${Math.round(tone + 40)},${Math.round(tone * 0.72)},${Math.round(tone * 0.45)})`;
    ctx.fillRect(0, p * ph, size, ph - 2);
    for (let i = 0; i < 24; i++) {
      ctx.strokeStyle = `rgba(60,35,15,${0.05 + Math.random() * 0.1})`;
      ctx.lineWidth = 0.5 + Math.random();
      ctx.beginPath();
      const y = p * ph + Math.random() * ph;
      ctx.moveTo(0, y);
      for (let x = 0; x <= size; x += 32) {
        ctx.lineTo(x, y + Math.sin(x * 0.02 + i) * 3);
      }
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(20,12,6,0.8)';
    ctx.fillRect(0, p * ph + ph - 2, size, 2);
  }
  addNoise(ctx, size, 18);
  return finish(canvas);
}

/** Sprite lumineux pour les particules. */
export function sparkTexture(size = 64): THREE.CanvasTexture {
  const { canvas, ctx } = createCanvas(size);
  const c = size / 2;
  const g = ctx.createRadialGradient(c, c, 0, c, c, c);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.3, 'rgba(255,220,150,0.8)');
  g.addColorStop(1, 'rgba(255,150,50,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return finish(canvas, 1, false);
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
  return finish(canvas, 1, false);
}
