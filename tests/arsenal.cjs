// Phase 5 — arsenal : switch 1/2 + molette (transition Lower/Raise), munitions
// et reload indépendants par arme, mêlée au couteau (V) sur hitbox zombie,
// HUD (nom + munitions) resynchronisé. Tout passe par les vraies entrées
// (clavier/souris Puppeteer) et le debug state.
// node tests/arsenal.cjs
const { openGame, report } = require('./harness.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const g = await openGame('');
  const checks = [];
  try {
    await g.start();
    // Isole les mesures : pas de vagues parasites, pickups neutralisés
    // (un ramassage +60 reserve fausserait les assertions de munitions).
    await g.eval(() => {
      const game = window.__game;
      game.zombies.reset();
      game.wavePhase = 'intermission';
      game.intermissionTimer = 99999;
      game.pickups.update = () => {};
    });
    await sleep(600);

    const arsenal = () => g.eval(() => window.__game.getDebugState().arsenal);
    const hud = () =>
      g.eval(() => ({
        name: document.getElementById('weapon-name').textContent,
        mag: document.getElementById('ammo-mag').textContent,
        reserve: document.getElementById('ammo-reserve').textContent,
      }));
    const weaponOf = (a, id) => a.weapons.find((w) => w.id === id);
    /** Attend la fin d'une transition de switch vers l'arme `id`. */
    const waitSwitch = (id) =>
      g.page.waitForFunction(
        (wid) => {
          const a = window.__game.getDebugState().arsenal;
          return a.activeId === wid && a.phase === 'idle';
        },
        { timeout: 60000, polling: 150 },
        id,
      );

    // --- 1) État initial : M4 active, 2 armes, HUD synchronisé ---
    let a = await arsenal();
    const m4Name = weaponOf(a, 'm4').name;
    const pistolName = weaponOf(a, 'pistol').name;
    let h = await hud();
    checks.push({
      ok: a.activeId === 'm4' && a.weapons.length === 2 && h.name === m4Name && h.mag === '30',
      label: 'arsenal initial : M4 active, 2 armes, HUD au nom de la M4',
      detail: `active=${a.activeId} armes=${a.weapons.length} hud=${JSON.stringify(h)}`,
    });

    // --- 2) Tir M4 (29/180) puis switch par la touche 2 ---
    await g.eval(() => window.__game.debugFireOnce());
    await sleep(400);
    const m4AmmoAfterShot = weaponOf(await arsenal(), 'm4').ammo;
    await g.page.keyboard.press('2');
    await waitSwitch('pistol');
    a = await arsenal();
    const m4 = weaponOf(a, 'm4');
    const pistol = weaponOf(a, 'pistol');
    checks.push({
      ok: a.activeId === 'pistol' && m4.ammo === m4AmmoAfterShot && pistol.ammo === 12 && pistol.reserve === 48,
      label: 'switch touche 2 → pistolet, munitions indépendantes par arme',
      detail: `m4=${m4.ammo}/${m4.reserve} (attendu ${m4AmmoAfterShot}) pistol=${pistol.ammo}/${pistol.reserve}`,
    });

    // --- 3) HUD resynchronisé au switch (nom + munitions du pistolet) ---
    h = await hud();
    checks.push({
      ok: h.name === pistolName && h.mag === String(pistol.ammo) && h.reserve === String(pistol.reserve),
      label: 'HUD à jour après switch (nom + munitions)',
      detail: JSON.stringify(h),
    });

    // --- 4) Tir pistolet puis reload (touche R) : état par arme conservé ---
    await g.eval(() => window.__game.debugFireOnce());
    await sleep(400);
    const pistolAfterShot = weaponOf(await arsenal(), 'pistol').ammo; // 11
    await g.page.keyboard.press('r');
    await g.page.waitForFunction(
      () => window.__game.getDebugState().arsenal.weapons.find((w) => w.id === 'pistol').reloading === true,
      { timeout: 30000, polling: 150 },
    );
    // Rendu logiciel ~3 fps : accélère le temps de jeu pour finir le reload.
    await g.eval(() => window.__game.debugSetTimeScale(10));
    await g.page.waitForFunction(
      () => {
        const p = window.__game.getDebugState().arsenal.weapons.find((w) => w.id === 'pistol');
        return p.reloading === false && p.ammo === 12;
      },
      { timeout: 60000, polling: 150 },
    );
    await g.eval(() => window.__game.debugSetTimeScale(1));
    a = await arsenal();
    const pistolReloaded = weaponOf(a, 'pistol');
    const m4DuringPistolReload = weaponOf(a, 'm4');
    checks.push({
      ok:
        pistolAfterShot === 11 &&
        pistolReloaded.ammo === 12 &&
        pistolReloaded.reserve === 47 &&
        m4DuringPistolReload.ammo === m4AmmoAfterShot,
      label: 'reload par arme (R) : pistolet 11→12, reserve 48→47, M4 intacte',
      detail: `pistol=${pistolReloaded.ammo}/${pistolReloaded.reserve} m4=${m4DuringPistolReload.ammo}`,
    });

    // --- 5) Switch retour touche 1 : munitions M4 conservées, HUD à jour ---
    await g.page.keyboard.press('1');
    await waitSwitch('m4');
    a = await arsenal();
    h = await hud();
    checks.push({
      ok: a.activeId === 'm4' && weaponOf(a, 'm4').ammo === m4AmmoAfterShot && h.name === m4Name && h.mag === String(m4AmmoAfterShot),
      label: 'switch touche 1 → M4, munitions conservées, HUD à jour',
      detail: `m4=${weaponOf(a, 'm4').ammo} hud=${JSON.stringify(h)}`,
    });

    // --- 6) Switch à la molette : bas → arme suivante, haut → précédente ---
    await g.page.mouse.wheel({ deltaY: 120 });
    await waitSwitch('pistol');
    const wheelDown = (await arsenal()).activeId;
    await g.page.mouse.wheel({ deltaY: -120 });
    await waitSwitch('m4');
    const wheelUp = (await arsenal()).activeId;
    checks.push({
      ok: wheelDown === 'pistol' && wheelUp === 'm4',
      label: 'switch à la molette (bas → pistolet, haut → M4)',
      detail: `bas=${wheelDown} haut=${wheelUp}`,
    });

    // --- 7) Mêlée (V) : zombie de debug devant le joueur, dégâts via hitbox ---
    // Arène : départ (0, 0, 12) face -Z, zombie figé à 1,8 m devant.
    await g.eval(() => {
      const game = window.__game;
      game.debugTeleport(0, 0, 12, 0);
      game.debugFreezeZombies(true); // la sortie de terre avance même gelée
      game.debugSpawnZombie(0, 10.2);
    });
    await g.page.waitForFunction(
      () => {
        const zs = window.__game.getDebugState().zombies.zombies;
        return zs.length === 1 && zs[0].state === 'chase';
      },
      { timeout: 90000, polling: 300 },
    );
    const zBefore = (await g.state()).zombies.zombies[0];
    // Vise le torse (zone y = 0,66 × 1,8 m ≈ 1,19 m au-dessus du sol).
    await g.eval((y) => window.__game.debugAimAt(0, y, 10.2), zBefore.groundY + 1.19);
    await sleep(1200); // laisse la caméra se resynchroniser (frame suivante)
    const ammoBeforeMelee = weaponOf(await arsenal(), 'm4').ammo;
    await g.page.keyboard.press('v');
    await g.page.waitForFunction(
      (hp) => {
        const zs = window.__game.getDebugState().zombies.zombies;
        return zs.length === 1 && zs[0].hp < hp;
      },
      { timeout: 60000, polling: 150 },
      zBefore.hp,
    );
    const zAfter = (await g.state()).zombies.zombies[0];
    const ammoAfterMelee = weaponOf(await arsenal(), 'm4').ammo;
    checks.push({
      ok: zAfter.hp < zBefore.hp && ammoAfterMelee === ammoBeforeMelee,
      label: 'coup de mêlée (V) damage un zombie à courte portée, sans munitions',
      detail: `PV ${zBefore.hp} → ${zAfter.hp} (attendu 55 torse), munitions ${ammoBeforeMelee} → ${ammoAfterMelee}`,
    });
  } finally {
    const ok = report('arsenal (phase 5)', checks, g.errors);
    await g.close();
    process.exit(ok ? 0 : 1);
  }
})().catch((e) => {
  console.error('ERREUR harnais :', e.message);
  process.exit(2);
});
