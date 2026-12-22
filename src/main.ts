import './style.css';
import { Game } from './core/Game';
import { loadAssets } from './world/assets';

async function boot(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement | null;
  if (!canvas) throw new Error('Canvas #game-canvas introuvable');

  const overlayText = document.getElementById('overlay-text');
  const button = document.getElementById('overlay-button') as HTMLButtonElement | null;

  try {
    // Charge les assets (textures PBR, HDRI, modèles) avant de construire le jeu
    const assets = await loadAssets((ratio) => {
      if (overlayText) {
        overlayText.textContent = `Chargement des assets… ${Math.round(ratio * 100)} %`;
      }
    });

    await Game.create(canvas, assets).then((game) => {
      // Handle de debug pour les tests headless / la console
      (window as unknown as Record<string, unknown>).__game = game;
    });
    if (button) button.disabled = false;
  } catch (err) {
    console.error(err);
    if (overlayText) {
      overlayText.textContent = `Erreur de chargement : ${(err as Error).message}`;
    }
  }
}

void boot();
