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
    const msg = (err as Error).message;
    // Contexte graphique impossible à créer : limite de contextes WebGL
    // du navigateur (trop d'onglets du jeu ouverts) ou processus GPU en
    // erreur — message explicite plutôt que l'erreur three.js brute.
    const friendly = /getSupportedExtensions|getContext|webgl|webgpu/i.test(msg)
      ? 'Graphiques indisponibles : fermez les autres onglets du jeu (le navigateur limite les contextes WebGL) ou redémarrez le navigateur, puis rechargez cette page.'
      : `Erreur de chargement : ${msg}`;
    if (overlayText) {
      overlayText.textContent = friendly;
    }
  }
}

void boot();
