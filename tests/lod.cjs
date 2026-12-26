// Phase 4 — perf de rendu : drones instanciés (mapping instanceId → drone)
// et LOD zombies (géométries simplifiées + hystérésis anti-popping).
// node tests/lod.cjs        (arène, distances horizontales)
const { openGame, report } = require('./harness.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const g = await openGame('');
  const checks = [];
  try {
    await g.start();
    // Isole les mesures : pas de vagues parasites
    await g.eval(() => {
      const game = window.__game;
      game.zombies.reset();
      game.wavePhase = 'intermission';
      game.intermissionTimer = 99999;
    });
    await sleep(2500); // laisse finir la simplification LOD async

    // --- 1) Drones instanciés : 6 InstancedMesh (corps + 4 rotors + yeux) ---
    const droneInfo = await g.eval(() => {
      const t = window.__game.targets;
      const ims = [];
      t.group.traverse((o) => { if (o.isInstancedMesh) ims.push(o.count); });
      return { drones: t.drones.length, instancedMeshes: ims.length, counts: ims };
    });
    checks.push({
      ok: droneInfo.drones === 6 && droneInfo.instancedMeshes === 6 && droneInfo.counts.every((c) => c === 6),
      label: 'drones instanciés (6 InstancedMesh × 6 instances)',
      detail: JSON.stringify(droneInfo),
    });

    // --- 2) Mapping des impacts : tirer sur un drone figé lui retire des PV ---
    await g.eval(() => { window.__game.targets.update = () => {}; }); // fige positions/matrices
    await sleep(400);
    const d0 = await g.eval(() => window.__game.targets.drones[0].position.toArray());
    await g.eval((x, y, z) => {
      const game = window.__game;
      game.debugTeleport(x + 4, y - 1.6, z);
      game.debugAimAt(x, y, z);
    }, d0[0], d0[1], d0[2]);
    await sleep(1500);
    const hpBefore = await g.eval(() => window.__game.targets.drones[0].hp);
    for (let i = 0; i < 4; i++) {
      await g.eval((x, y, z) => { window.__game.debugAimAt(x, y, z); window.__game.debugFireOnce(); }, d0[0], d0[1], d0[2]);
      await sleep(600);
    }
    const hpAfter = await g.eval(() => window.__game.targets.drones[0].hp);
    checks.push({
      ok: hpAfter < hpBefore,
      label: 'impact drone via instanceId (raycast instancié)',
      detail: `PV ${hpBefore} → ${hpAfter}`,
    });

    // --- 3) Géométries LOD construites (~20 % des triangles du prototype) ---
    const lodInfo = await g.eval(() => {
      const zm = window.__game.zombies;
      const src = [];
      zm.proto.traverse((o) => { if (o.isSkinnedMesh) src.push(o.geometry.index.count / 3); });
      const lod = zm.lodGeos.map((geo) => (geo ? geo.index.count / 3 : 0));
      return { src, lod };
    });
    const srcTotal = lodInfo.src.reduce((a, b) => a + b, 0);
    const lodTotal = lodInfo.lod.reduce((a, b) => a + b, 0);
    checks.push({
      ok: lodInfo.lod.length === lodInfo.src.length && lodTotal > 0 && lodTotal < srcTotal * 0.3,
      label: 'géométries LOD simplifiées (~20 % des tris)',
      detail: `${srcTotal} → ${lodTotal} tris`,
    });

    // --- 4) Hystérésis : 50 m → LOD, 30 m → complet, 40 m → état conservé ---
    await g.eval(() => { window.__game.debugFreezeZombies(true); window.__game.debugSetTimeScale(10); });
    const st = await g.state();
    const px = st.player.x, pz = st.player.z;
    await g.eval((x, z) => window.__game.debugSpawnZombie(x, z), px, pz - 50);
    await g.page.waitForFunction(() => {
      const zs = window.__game.getDebugState().zombies.zombies;
      return zs.length === 1 && zs[0].state === 'chase';
    }, { timeout: 60000, polling: 300 });
    await g.eval(() => window.__game.debugSetTimeScale(1));
    const lodAt = async () => {
      await sleep(900);
      const s = await g.state();
      return s.zombies.zombies[0].lod;
    };
    const sequence = [];
    sequence.push(await lodAt()); // 50 m : LOD actif
    await g.eval((x, z) => window.__game.debugTeleport(x, 0, z), px, pz - 20);
    sequence.push(await lodAt()); // 30 m : complet
    await g.eval((x, z) => window.__game.debugTeleport(x, 0, z), px, pz - 10);
    sequence.push(await lodAt()); // 40 m : reste complet (bande)
    await g.eval((x, z) => window.__game.debugTeleport(x, 0, z), px, pz);
    sequence.push(await lodAt()); // 50 m : LOD actif
    await g.eval((x, z) => window.__game.debugTeleport(x, 0, z), px, pz - 10);
    sequence.push(await lodAt()); // 40 m : reste LOD (bande)
    checks.push({
      ok: JSON.stringify(sequence) === JSON.stringify([true, false, false, true, true]),
      label: 'hystérésis LOD 45/35 m sans popping',
      detail: `50/30/40/50/40 m → ${JSON.stringify(sequence)}`,
    });
  } finally {
    const ok = report('lod/perf (phase 4)', checks, g.errors);
    await g.close();
    process.exit(ok ? 0 : 1);
  }
})().catch((e) => { console.error(e); process.exit(1); });
