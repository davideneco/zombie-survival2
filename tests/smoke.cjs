// Test de fumée de base : les deux maps démarrent, le jeu tourne, pas d'erreur console.
// node .cache/smoke.cjs
const { openGame, report } = require('./harness.cjs');

async function checkMap(name, query) {
  const g = await openGame(query);
  const checks = [];
  try {
    const boot = await g.state();
    checks.push({ ok: boot.state === 'menu' || boot.state === 'playing', label: 'état initial', detail: boot.state });
    checks.push({ ok: boot.map.id === name, label: 'map chargée', detail: `${boot.map.name} (${boot.map.id})` });

    await g.start();
    await new Promise((r) => setTimeout(r, 1500));
    const s = await g.state();
    checks.push({ ok: s.state === 'playing', label: 'partie démarrée', detail: s.state });
    checks.push({ ok: s.player.alive === true && s.player.health > 0, label: 'joueur vivant', detail: `PV ${s.player.health}` });
    checks.push({
      ok: Math.abs(s.player.y - s.player.groundY) < 1.5,
      label: 'joueur au sol (pas de chute/vol)',
      detail: `y=${s.player.y} sol=${s.player.groundY}`,
    });

    const info = await g.renderInfo();
    const fps = await g.fps(2000);
    console.log(`[${name}] rendu=${info.backend} webgpu=${info.isWebGPU} draws=${info.calls} tris=${info.triangles} fps=${fps}`);
    // Rendu logiciel headless : le FPS n'est pas représentatif, on le journalise seulement.
    checks.push({ ok: info.calls > 0 && info.triangles > 0, label: 'géométrie soumise au GPU', detail: `${info.calls} draws, ${info.triangles} tris, ${fps} fps (logiciel)` });

    const shot = await g.shot(`smoke-${name}`);
    console.log(`[${name}] capture : ${shot}`);
    return report(`smoke ${name}`, checks, g.errors);
  } finally {
    await g.close();
  }
}

(async () => {
  let ok = true;
  ok = (await checkMap('arena', '')) && ok;
  ok = (await checkMap('romaniargues', '?map=romaniargues')) && ok;
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('ERREUR harnais :', e.message);
  process.exit(2);
});
