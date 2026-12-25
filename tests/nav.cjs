// Phase 3 — navigation : grille, ligne de vue, A* et poursuite contournant un obstacle.
// node tests/nav.cjs [query]        (défaut : arène)
const { openGame, report } = require('./harness.cjs');

const query = process.argv[2] || '';

(async () => {
  const g = await openGame(query);
  const checks = [];
  try {
    await g.start();

    // --- 1) Grille construite depuis les colliders du niveau ---
    const stats = await g.eval(() => window.__game.zombies.nav.stats);
    console.log('grille :', JSON.stringify(stats));
    checks.push({ ok: stats.cells > 100, label: 'grille créée', detail: `${stats.cols}×${stats.rows} cellules de ${stats.cellSize} m` });
    checks.push({ ok: stats.blocked > 0, label: 'obstacles marqués', detail: `${stats.blocked} cellules bloquées` });

    // --- 2) Scénario : un obstacle INTÉRIEUR (pas le bord de map), avec un
    //        chemin qui existe réellement entre les deux points choisis ---
    const scenario = await g.eval(() => {
      const game = window.__game;
      const nav = game.zombies.nav;
      const level = game.level;
      const bounds = level.bounds ?? { minX: -19, maxX: 19, minZ: -19, maxZ: 19 };
      const inside = (x, z) =>
        x > bounds.minX + 1 && x < bounds.maxX - 1 && z > bounds.minZ + 1 && z < bounds.maxZ - 1;

      const obstacles = level.colliders.filter((b) => {
        const h = b.max.y - b.min.y;
        const sx = b.max.x - b.min.x;
        const sz = b.max.z - b.min.z;
        const cx = (b.min.x + b.max.x) / 2;
        const cz = (b.min.z + b.max.z) / 2;
        // Tout obstacle qui bloque un zombie dans la grille (caisse, mur, bâtiment)
        return h > 0.5 && h < 12 && Math.max(sx, sz) > 1.0 && Math.min(sx, sz) < 3.5 && inside(cx, cz);
      });

      console.log('candidats obstacles :', obstacles.length);
      for (const b of obstacles) {
        const cx = (b.min.x + b.max.x) / 2;
        const cz = (b.min.z + b.max.z) / 2;
        const alongX = b.max.x - b.min.x >= b.max.z - b.min.z;
        // Points de part et d'autre de l'obstacle, sur son axe le plus fin
        const a = alongX ? { x: cx, z: b.min.z - 2.5 } : { x: b.min.x - 2.5, z: cz };
        const c = alongX ? { x: cx, z: b.max.z + 2.5 } : { x: b.max.x + 2.5, z: cz };
        if (!inside(a.x, a.z) || !inside(c.x, c.z)) continue;
        if (nav.isBlockedWorld(a.x, a.z) || nav.isBlockedWorld(c.x, c.z)) continue;
        const path = nav.findPath(a.x, a.z, c.x, c.z);
        if (!path || path.length < 2) continue;
        return {
          a,
          b: c,
          obstacle: { minX: b.min.x, maxX: b.max.x, minZ: b.min.z, maxZ: b.max.z, minY: b.min.y, maxY: b.max.y },
          pathPoints: path.length,
          losBlocked: nav.hasLineOfSight(a.x, a.z, c.x, c.z),
          losFree: nav.hasLineOfSight(a.x, a.z, a.x + 1.2, a.z),
          directDistance: Math.hypot(c.x - a.x, c.z - a.z),
        };
      }
      return null;
    });
    checks.push({ ok: !!scenario, label: 'obstacle intérieur avec chemin de contournement', detail: scenario ? JSON.stringify(scenario.obstacle) : 'aucun candidat' });

    if (scenario) {
      checks.push({ ok: scenario.losBlocked === false, label: 'ligne de vue coupée par l’obstacle' });
      checks.push({ ok: scenario.losFree === true, label: 'ligne de vue libre à côté' });
      checks.push({ ok: scenario.pathPoints >= 2, label: 'chemin A* par au-dessus/par le côté', detail: `${scenario.pathPoints} waypoints` });

      // Tous les segments du chemin doivent rester praticables
      const pathCheck = await g.eval(
        ([a, b]) => {
          const game = window.__game;
          const nav = game.zombies.nav;
          const level = game.level;
          const pts = nav.findPath(a.x, a.z, b.x, b.z);
          if (!pts) return { ok: false, raison: 'null', samples: 0, écartArrivée: -1 };
          // Contrôle contre les VRAIS colliders (pas les cellules de la grille,
          // qui sont une approximation) : le chemin ne doit traverser aucun
          // obstacle qui gêne un corps entre 0,45 m et 1,8 m au-dessus du sol.
          const obstacles = level.colliders.filter((c) => {
            const gy = level.getGroundHeight((c.min.x + c.max.x) / 2, (c.min.z + c.max.z) / 2);
            return c.max.y - gy > 0.45 && c.min.y - gy < 1.8;
          });
          const marge = 0.05;
          let prev = { x: a.x, z: a.z };
          let samples = 0;
          for (const p of pts) {
            const d = Math.hypot(p.x - prev.x, p.z - prev.z);
            const n = Math.max(1, Math.ceil(d / 0.2));
            for (let i = 0; i <= n; i++) {
              const t = i / n;
              const x = prev.x + (p.x - prev.x) * t;
              const z = prev.z + (p.z - prev.z) * t;
              samples += 1;
              for (const c of obstacles) {
                if (x > c.min.x + marge && x < c.max.x - marge && z > c.min.z + marge && z < c.max.z - marge) {
                  return { ok: false, raison: 'segment dans un obstacle réel', samples, écartArrivée: -1 };
                }
              }
            }
            prev = p;
          }
          const fin = pts[pts.length - 1];
          return { ok: true, samples, écartArrivée: +Math.hypot(fin.x - b.x, fin.z - b.z).toFixed(2) };
        },
        [scenario.a, scenario.b],
      );
      checks.push({ ok: pathCheck.ok, label: 'chemin sans traverser d’obstacle réel', detail: `${pathCheck.samples} échantillons ${pathCheck.raison ?? ''}` });
      checks.push({ ok: pathCheck.ok && pathCheck.écartArrivée < 2, label: 'arrivée à destination', detail: `écart ${pathCheck.écartArrivée} m` });

      // --- 3) Comportement : le zombie contourne l'obstacle pour atteindre le joueur ---
      await g.eval(
        ([a, b]) => {
          const game = window.__game;
          game.zombies.waveActive = false; // pas de renfort pendant le test
          game.zombies.debugKillAll();
          // Bloque aussi la boucle de vagues du Game (sinon la vague suivante
          // fait apparaître d'autres zombies et fausse le suivi).
          game.wavePhase = 'intermission';
          game.intermissionTimer = 9999;
          game.debugTeleport(a.x, game.level.getGroundHeight(a.x, a.z), a.z);
          game.debugSpawnZombie(b.x, b.z);
          game.debugSetTimeScale(6);
        },
        [scenario.a, scenario.b],
      );
      const initial = scenario.directDistance;
      let minDist = initial;
      let pathUsed = false;
      let deviation = 0;
      let lastPos = null;
      let stuck = 0;
      const t0 = Date.now();
      while (Date.now() - t0 < 90000) {
        await new Promise((r) => setTimeout(r, 400));
        const s = await g.state();
        // Suit le zombie le plus proche du point de spawn choisi (les autres
        // zombies éventuels ne doivent pas fausser la mesure).
        const z = s.zombies.zombies
          .slice()
          .sort((p, q) => Math.hypot(p.x - scenario.b.x, p.z - scenario.b.z) - Math.hypot(q.x - scenario.b.x, q.z - scenario.b.z))[0];
        if (!z) break;
        minDist = Math.min(minDist, z.dist);
        if (z.path > 0) pathUsed = true;
        // Écart par rapport à la ligne droite zombie -> joueur : un contournement
        // réel s'écarte de cette ligne (l'A* peut être recalculé entre deux relevés).
        const vx = scenario.a.x - scenario.b.x;
        const vz = scenario.a.z - scenario.b.z;
        const len = Math.hypot(vx, vz) || 1;
        deviation = Math.max(deviation, Math.abs((z.x - scenario.b.x) * vz - (z.z - scenario.b.z) * vx) / len);
        if (lastPos && Math.hypot(z.x - lastPos.x, z.z - lastPos.z) < 0.05) stuck += 1;
        else stuck = 0;
        lastPos = { x: z.x, z: z.z };
        if (z.dist < 2.2) break;
      }
      checks.push({
        ok: minDist < initial * 0.6,
        label: 'le zombie contourne et se rapproche',
        detail: `distance ${initial.toFixed(1)} m → ${minDist.toFixed(1)} m`,
      });
      checks.push({
        ok: pathUsed || deviation > 0.5,
        label: 'contournement réel (chemin A* ou trajectoire déviée)',
        detail: `chemin vu: ${pathUsed}, écart max à la ligne droite: ${deviation.toFixed(2)} m`,
      });
      checks.push({ ok: stuck < 12, label: 'jamais durablement bloqué', detail: `${stuck} relevés immobiles` });
      await g.shot('nav');
    }

    return report(`navigation ${query || 'arène'}`, checks, g.errors);
  } finally {
    await g.close();
  }
})().then((ok) => process.exit(ok ? 0 : 1)).catch((e) => {
  console.error('ERREUR :', e.message);
  process.exit(2);
});
