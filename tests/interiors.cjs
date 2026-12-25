// Phase 6 — intérieurs : bâtiments visitables, porte franchissable à pied,
// chemin de zombie jusqu'à l'intérieur, budget de rendu.
// node tests/interiors.cjs
const { openGame, report } = require('./harness.cjs');

(async () => {
  const t0 = Date.now();
  const g = await openGame('?map=romaniargues');
  const bootMs = Date.now() - t0;
  const checks = [];
  try {
    await g.start();
    const info = await g.eval(() => {
      const level = window.__game.level;
      return {
        detailed: level.detailedBuildingCount,
        total: level.buildingCount,
        doors: level.doors.length,
        floors: level.interiorFloors.length,
        interiorPoints: level.interiorPoints.length,
        colliders: level.colliders.length,
      };
    });
    console.log('bâtiments :', JSON.stringify(info), `boot ${bootMs} ms`);
    checks.push({ ok: info.detailed >= 25, label: 'bâtiments avec intérieur', detail: `${info.detailed}/${info.total}` });
    checks.push({ ok: info.doors >= info.detailed, label: 'chaque intérieur a une porte', detail: `${info.doors} portes` });
    checks.push({ ok: info.interiorPoints > 50, label: 'points intérieurs disponibles', detail: `${info.interiorPoints}` });

    // --- 1) Chemin de zombie de l'extérieur vers l'intérieur ---
    const nav = await g.eval(() => {
      const game = window.__game;
      const level = game.level;
      const nav = game.zombies.nav;
      const door = level.doors[0];
      const floor = level.interiorFloors[0];
      const cx = (floor.minX + floor.maxX) / 2;
      const cz = (floor.minZ + floor.maxZ) / 2;
      const dx = door.x - cx;
      const dz = door.z - cz;
      const len = Math.hypot(dx, dz) || 1;
      const outside = { x: door.x + (dx / len) * 6, z: door.z + (dz / len) * 6 };
      // Cible : 1,5 m à l'intérieur de la porte (zone d'entrée dégagée), pas un
      // point de mobilier qui peut être occupé par une table ou une caisse.
      const target = { x: door.x - (dx / len) * 1.5, z: door.z - (dz / len) * 1.5 };
      const path = target ? nav.findPath(outside.x, outside.z, target.x, target.z) : null;
      return { outside, door, target, path: path ? path.length : null, floorY: floor.floorY, center: { x: cx, z: cz } };
    });
    checks.push({
      ok: !!nav.path && nav.path >= 1,
      label: 'chemin A* de dehors vers le dedans',
      detail: nav.path ? `${nav.path} waypoints` : 'aucun chemin',
    });

    // --- 2) Le joueur traverse la porte en marchant ---
    await g.eval((s) => {
      const game = window.__game;
      game.zombies.waveActive = false;
      game.zombies.debugKillAll();
      game.wavePhase = 'intermission';
      game.intermissionTimer = 9999;
      game.debugTeleport(s.outside.x, game.level.getGroundHeight(s.outside.x, s.outside.z) + 0.05, s.outside.z);
      game.debugAimAt(s.door.x, s.floorY + 1.2, s.door.z);
      game.debugSetTimeScale(6);
    }, nav);
    await new Promise((r) => setTimeout(r, 600));
    const before = await g.state();
    await g.hold('KeyW', 9000);
    const after = await g.state();
    const inside = await g.eval(
      ([x, z]) => {
        const insidePolygon = (px, pz, poly) => {
          let hit = false;
          for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const [xi, zi] = poly[i];
            const [xj, zj] = poly[j];
            if (zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) hit = !hit;
          }
          return hit;
        };
        return window.__game.level.interiorFloors.some(
          (f) => x > f.minX && x < f.maxX && z > f.minZ && z < f.maxZ && insidePolygon(x, z, f.polygon),
        );
      },
      [after.player.x, after.player.z],
    );
    const moved = Math.hypot(after.player.x - before.player.x, after.player.z - before.player.z);
    console.log(`marche : (${before.player.x.toFixed(1)}, ${before.player.z.toFixed(1)}) -> (${after.player.x.toFixed(1)}, ${after.player.z.toFixed(1)})`, 'intérieur =', inside);
    checks.push({ ok: moved > 1.5, label: 'le joueur avance', detail: `${moved.toFixed(2)} m parcourus` });
    checks.push({
      ok: inside === true,
      label: 'le joueur entre dans le bâtiment par la porte',
      detail: `position (${after.player.x.toFixed(1)}, ${after.player.z.toFixed(1)})`,
    });
    await g.shot('interieur-apres-marche');

    // --- 3) Budget de rendu ---
    const render = await g.renderInfo();
    console.log('rendu :', JSON.stringify(render));
    checks.push({ ok: render.calls < 900, label: 'draw calls sous contrôle', detail: `${render.calls} draws, ${render.triangles} triangles` });

    return report('intérieurs', checks, g.errors);
  } finally {
    await g.close();
  }
})().then((ok) => process.exit(ok ? 0 : 1)).catch((e) => {
  console.error('ERREUR :', e.message);
  process.exit(2);
});
