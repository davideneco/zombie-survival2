import './style.css';
import { Game } from './core/Game';
import { loadAssets } from './world/assets';

async function boot(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement | null;
  if (!canvas) throw new Error('Canvas #game-canvas introuvable');

  const overlayText = document.getElementById('overlay-text');
  const button = document.getElementById('overlay-button') as HTMLButtonElement | null;

  // Charge les assets PBR + HDRI avant de construire le jeu
  const assets = await loadAssets((ratio) => {
    if (overlayText) {
      overlayText.textContent = `Chargement des assets PBR… ${Math.round(ratio * 100)} %`;
    }
  });

  if (button) button.disabled = false;
  new Game(canvas, assets);
}

void boot();
