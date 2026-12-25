// Harnais de test headless réutilisable — FPS Photoréaliste (zombie-survival2)
// Usage : const { openGame } = require('./harness.cjs');
// Le rendu utilise le GPU réel si disponible (WebGPU sinon repli WebGL2).
const puppeteer = require('puppeteer-core');
const fs = require('node:fs');
const path = require('node:path');

const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome-stable';
const BASE = process.env.BASE_URL || 'http://localhost:5173';
const SHOTS = path.join(__dirname, '..', '.cache', 'shots');

// Configuration figée après sondes (voir .cache/NOTES-tests.md) :
// - WebGPU headless inutilisable ici (processus GPU qui plante) -> repli WebGL2 forcé.
// - Seul le rendu logiciel SwiftShader fonctionne de façon fiable : ~2-5 fps en
//   720p. Les tests pilotent donc l'état du jeu (getDebugState, debugSetTimeScale),
//   jamais le temps réel, et le FPS réel devra être mesuré dans un vrai navigateur.
const FLAGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader',
  '--window-size=1024,576',
  '--hide-scrollbars',
  '--mute-audio',
];

const EXTRA = process.env.CHROME_FLAGS ? JSON.parse(process.env.CHROME_FLAGS) : null;

async function openGame(query = '', options = {}) {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: EXTRA ? ['--no-sandbox', '--disable-dev-shm-usage', ...EXTRA] : FLAGS,
    defaultViewport: options.viewport ?? { width: 1024, height: 576 },
  });
  const page = await browser.newPage();
  const logs = [];
  const errors = [];
  page.on('console', (m) => {
    const t = m.type();
    const text = `${t}: ${m.text()}`;
    logs.push(text);
    if (t === 'error') errors.push(text);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => errors.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));

  const params = new URLSearchParams(query);
  if (options.renderer !== false && !params.has('renderer')) params.set('renderer', 'webgl');
  const qs = params.toString();
  const url = `${BASE}/${qs ? `?${qs}` : ''}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  // Attend que le jeu soit construit (assets chargés + Game.create terminé)
  await page.waitForFunction('window.__game !== undefined', { timeout: 180000, polling: 500 });

  const api = {
    browser,
    page,
    logs,
    errors,
    url,
    /** Démarre la partie (clic sur le bouton de l'overlay). */
    async start() {
      await page.waitForFunction(
        'document.getElementById("overlay-button") && !document.getElementById("overlay-button").disabled',
        { timeout: 60000 },
      );
      await page.click('#overlay-button');
      await page.waitForFunction('window.__game.getDebugState().state === "playing"', {
        timeout: 30000,
        polling: 100,
      });
    },
    state: () => page.evaluate(() => window.__game.getDebugState()),
    eval: (fn, ...args) => page.evaluate(fn, ...args),
    /** Info rendu : backend, draw calls, triangles, programmes. */
    renderInfo: () =>
      page.evaluate(() => {
        const g = window.__game;
        const r = g.renderer;
        const backend = r?.backend?.constructor?.name ?? 'inconnu';
        const info = r?.info ?? {};
        return {
          backend,
          isWebGPU: Boolean(r?.backend?.isWebGPUBackend),
          calls: info.render?.drawCalls ?? info.render?.calls ?? null,
          triangles: info.render?.triangles ?? null,
          frame: info.render?.frame ?? null,
          programs: info.programs?.length ?? null,
          geometries: info.memory?.geometries ?? null,
          textures: info.memory?.textures ?? null,
        };
      }),
    /** FPS mesuré sur requestAnimationFrame pendant `ms` millisecondes. */
    fps: (ms = 2000) =>
      page.evaluate(
        (duration) =>
          new Promise((resolve) => {
            let frames = 0;
            const t0 = performance.now();
            const tick = () => {
              frames += 1;
              if (performance.now() - t0 < duration) requestAnimationFrame(tick);
              else resolve(+(frames / ((performance.now() - t0) / 1000)).toFixed(1));
            };
            requestAnimationFrame(tick);
          }),
        ms,
      ),
    async shot(name) {
      const file = path.join(SHOTS, `${name}.png`);
      await page.screenshot({ path: file });
      return file;
    },
    /** Enfonce une touche du jeu pendant `ms` (clavier réel). */
    async hold(key, ms = 500) {
      await page.keyboard.down(key);
      await new Promise((r) => setTimeout(r, ms));
      await page.keyboard.up(key);
    },
    async close() {
      await browser.close();
    },
  };
  return api;
}

/** Petit rapporteur : assertions + impression compacte. */
function report(name, checks, errors) {
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n=== ${name} ===`);
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
  if (errors.length) {
    console.log(`--- ${errors.length} erreur(s) console/page ---`);
    for (const e of errors.slice(0, 15)) console.log('  ' + e);
  }
  console.log(`Résultat : ${checks.length - failed.length}/${checks.length} PASS, ${errors.length} erreur(s)`);
  return failed.length === 0 && errors.length === 0;
}

module.exports = { openGame, report, SHOTS, BASE };
