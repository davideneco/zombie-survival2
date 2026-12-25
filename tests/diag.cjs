// Diagnostic visuel : charge plusieurs URLs, capture chacune, imprime backend + erreurs.
// node .cache/diag.cjs "?map=romaniargues&ao=off" "?map=romaniargues&ao=only" ...
const { openGame } = require('./harness.cjs');

(async () => {
  const queries = process.argv.slice(2);
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i];
    const g = await openGame(q);
    try {
      await g.start();
      await new Promise((r) => setTimeout(r, 2000));
      const info = await g.renderInfo();
      const s = await g.state();
      const file = await g.shot(`diag-${i}`);
      console.log(
        `[${i}] ${q} -> backend=${info.backend} draws=${info.calls} tris=${info.triangles} ` +
          `joueur=(${s.player.x},${s.player.y},${s.player.z}) sol=${s.player.groundY} shot=${file} erreurs=${g.errors.length}`,
      );
      for (const e of g.errors.slice(0, 5)) console.log('    ' + e);
      const info2 = g.logs.filter((l) => l.includes('[FPS]'));
      for (const l of info2) console.log('    ' + l);
    } catch (e) {
      console.log(`[${i}] ${q} -> ECHEC ${e.message}`);
    } finally {
      await g.close();
    }
  }
})();
