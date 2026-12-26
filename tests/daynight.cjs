// Phase 7 — cycle jour/nuit : horloge 14 min, ambiance progressive (exposition,
// HDRI, soleil/lune, fog), bonus de PV zombies la nuit, option auto/jour/nuit
// persistée, captures jour/nuit comparables sur les deux maps.
// node tests/daynight.cjs
const { openGame, report } = require('./harness.cjs');
const fs = require('node:fs');
const zlib = require('node:zlib');

// Attend N frames rendues (rendu software ~3 fps : ne pas piloter au temps réel).
const waitFrames = (g, n = 6) =>
  g.eval(
    (k) =>
      new Promise((resolve) => {
        let i = 0;
        const tick = () => {
          if (++i >= k) resolve(null);
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    n,
  );

/** Luminosité moyenne d'une capture PNG (décodeur minimal + zlib node) :
 *  prouve que la nuit est réellement plus sombre à l'écran, pas seulement
 *  dans l'état du jeu. Gère les PNG 8 bits RGB/RGBA non entrelacés. */
function pngLuminance(file) {
  const buf = fs.readFileSync(file);
  let pos = 8; // signature PNG
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`PNG non supporté (bitDepth=${bitDepth}, colorType=${colorType})`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[x] = v;
    }
  }
  // Luminosité moyenne Rec.709, échantillonnée (1 pixel sur 5) pour la vitesse.
  let sum = 0;
  let count = 0;
  for (let i = 0; i + 2 < out.length; i += channels * 5) {
    sum += 0.2126 * out[i] + 0.7152 * out[i + 1] + 0.0722 * out[i + 2];
    count++;
  }
  return sum / count;
}

/** Isole le cycle : pas de vagues parasites, zombies figés, HUD masqué
 *  (captures 3D pures) et pose de caméra fixe pour comparer jour/nuit. */
async function isolate(g) {
  await g.eval(() => {
    const game = window.__game;
    game.zombies.reset();
    game.wavePhase = 'intermission';
    game.intermissionTimer = 99999;
    game.debugFreezeZombies(true);
    document.getElementById('hud').style.display = 'none';
    const p = game.level.playerStart;
    game.debugTeleport(p.x, p.y, p.z, game.level.playerYaw);
    const c = game.level.targetCenter;
    game.debugAimAt(c.x, c.y + 1.5, c.z);
  });
}

async function checkArena() {
  const checks = [];
  const g = await openGame('');
  try {
    await g.start();
    await isolate(g);

    // --- 1) Passage jour -> nuit via l'API de debug ---
    await g.eval(() => window.__game.debugSetTimeOfDay(12));
    await waitFrames(g, 8);
    const day = await g.state();
    const shotDay = await g.shot('daynight-arena-jour');
    await g.eval(() => window.__game.debugSetTimeOfDay(23));
    await waitFrames(g, 8);
    const night = await g.state();
    const shotNight = await g.shot('daynight-arena-nuit');

    checks.push({
      ok: day.daynight.night === 0 && night.daynight.night === 1 &&
        day.daynight.clock === '12:00' && night.daynight.clock === '23:00',
      label: 'passage jour→nuit via debugSetTimeOfDay (facteur + horloge)',
      detail: `midi night=${day.daynight.night} (${day.daynight.clock}), 23h night=${night.daynight.night} (${night.daynight.clock})`,
    });

    // --- 2) Exposition / HDRI / soleil / fog changent effectivement ---
    checks.push({
      ok: night.daynight.exposure < day.daynight.exposure * 0.6 &&
        night.daynight.envIntensity < day.daynight.envIntensity * 0.5 &&
        night.daynight.sunIntensity < day.daynight.sunIntensity * 0.2 &&
        night.daynight.hemiIntensity < day.daynight.hemiIntensity &&
        night.daynight.fogColor !== day.daynight.fogColor &&
        night.daynight.fogFar < day.daynight.fogFar,
      label: 'exposition / HDRI / soleil / hémisphère / fog changent (arène)',
      detail: `expo ${day.daynight.exposure}→${night.daynight.exposure}, env ${day.daynight.envIntensity}→${night.daynight.envIntensity}, soleil ${day.daynight.sunIntensity}→${night.daynight.sunIntensity}, fog ${day.daynight.fogColor}/${day.daynight.fogFar}→${night.daynight.fogColor}/${night.daynight.fogFar}`,
    });

    // --- 3) Captures comparables : la nuit est réellement plus sombre ---
    const lumDay = pngLuminance(shotDay);
    const lumNight = pngLuminance(shotNight);
    checks.push({
      ok: lumNight < lumDay * 0.7,
      label: 'capture nuit réellement plus sombre que jour (arène)',
      detail: `luminance ${lumDay.toFixed(1)} → ${lumNight.toFixed(1)}`,
    });

    // --- 4) Bonus de PV des zombies la nuit (+10 %) ---
    const st = await g.state();
    const px = st.player.x;
    const pz = st.player.z;
    await g.eval(() => window.__game.debugSetTimeOfDay(12));
    await g.eval((x, z) => window.__game.debugSpawnZombie(x, z), px + 6, pz + 6);
    await g.eval(() => window.__game.debugSetTimeOfDay(23));
    await g.eval((x, z) => window.__game.debugSpawnZombie(x, z), px - 6, pz - 6);
    const zs = await g.eval(() => window.__game.getDebugState().zombies);
    const hpDay = zs.zombies[0].hp;
    const hpNight = zs.zombies[1].hp;
    checks.push({
      ok: Math.abs(hpDay - 100) < 0.01 && Math.abs(hpNight - 110) < 0.01 && zs.healthBonus === 1.1,
      label: 'bonus de PV zombies la nuit (+10 % à nuit noire)',
      detail: `jour ${hpDay} PV, nuit ${hpNight} PV (healthBonus ×${zs.healthBonus})`,
    });

    // --- 5) Option « toujours jour » : clic sélecteur, sans saut brutal ---
    const justAfterDay = await g.eval(() => {
      document.querySelector('[data-dn="day"]').click();
      const s = window.__game.getDebugState();
      return { mode: s.daynight.mode, night: s.daynight.night, stored: localStorage.getItem('fps-zombie-daynight') };
    });
    checks.push({
      ok: justAfterDay.mode === 'day' && justAfterDay.stored === 'day' && justAfterDay.night > 0.99,
      label: 'option « toujours jour » : mode + persistance, pas de saut brutal',
      detail: `mode=${justAfterDay.mode}, localStorage=${justAfterDay.stored}, night juste après clic=${justAfterDay.night} (encore nuit, fondu à venir)`,
    });
    await g.page.waitForFunction(
      () => window.__game.getDebugState().daynight.night < 0.01,
      { timeout: 120000, polling: 300 },
    );
    const afterDayFade = await g.state();
    checks.push({
      ok: afterDayFade.daynight.night < 0.01 && afterDayFade.daynight.clock === '12:00' &&
        afterDayFade.daynight.exposure > night.daynight.exposure,
      label: 'fondu progressif nuit→jour abouti (exposition remontée, midi)',
      detail: `night=${afterDayFade.daynight.night}, clock=${afterDayFade.daynight.clock}, expo=${afterDayFade.daynight.exposure}`,
    });

    // --- 6) Option « toujours nuit » : fondu progressif jour→nuit ---
    const justAfterNight = await g.eval(() => {
      document.querySelector('[data-dn="night"]').click();
      const s = window.__game.getDebugState();
      return { mode: s.daynight.mode, night: s.daynight.night, stored: localStorage.getItem('fps-zombie-daynight') };
    });
    await waitFrames(g, 2);
    const midFade = await g.state();
    checks.push({
      ok: justAfterNight.mode === 'night' && justAfterNight.stored === 'night' &&
        justAfterNight.night < 0.05 && midFade.daynight.night > 0.001 && midFade.daynight.night < 0.999,
      label: 'option « toujours nuit » : fondu progressif (valeur intermédiaire)',
      detail: `juste après clic night=${justAfterNight.night}, 2 frames après night=${midFade.daynight.night}`,
    });
    await g.page.waitForFunction(
      () => window.__game.getDebugState().daynight.night > 0.99,
      { timeout: 120000, polling: 300 },
    );

    // --- 7) Persistance : rechargement → mode « nuit » restauré ---
    await g.page.reload({ waitUntil: 'domcontentloaded' });
    await g.page.waitForFunction('window.__game !== undefined', { timeout: 180000, polling: 500 });
    const restored = await g.state();
    checks.push({
      ok: restored.daynight.mode === 'night' && restored.daynight.night === 1 &&
        restored.daynight.exposure < 0.5,
      label: 'mode persisté restauré au rechargement (nuit appliquée au boot)',
      detail: `mode=${restored.daynight.mode}, night=${restored.daynight.night}, expo=${restored.daynight.exposure}`,
    });
    return report('daynight arène (phase 7)', checks, g.errors);
  } finally {
    // Nettoyage : remet l'option sur « auto » et efface la clé persistée.
    try {
      await g.eval(() => {
        const el = document.querySelector('[data-dn="auto"]');
        if (el) el.click();
        localStorage.removeItem('fps-zombie-daynight');
      });
    } catch { /* page déjà fermée */ }
    await g.close();
  }
}

async function checkRomaniargues() {
  const checks = [];
  const g = await openGame('?map=romaniargues');
  try {
    await g.start();
    await isolate(g);

    await g.eval(() => window.__game.debugSetTimeOfDay(12));
    await waitFrames(g, 8);
    const day = await g.state();
    const shotDay = await g.shot('daynight-romaniargues-jour');
    await g.eval(() => window.__game.debugSetTimeOfDay(23));
    await waitFrames(g, 8);
    const night = await g.state();
    const shotNight = await g.shot('daynight-romaniargues-nuit');

    checks.push({
      ok: day.daynight.night === 0 && night.daynight.night === 1,
      label: 'passage jour→nuit via debugSetTimeOfDay (Romaniargues)',
      detail: `midi night=${day.daynight.night}, 23h night=${night.daynight.night}`,
    });
    checks.push({
      ok: Math.abs(day.daynight.exposure - 0.82) < 0.01 &&
        Math.abs(day.daynight.envIntensity - 0.65) < 0.01 &&
        night.daynight.exposure < day.daynight.exposure * 0.6 &&
        night.daynight.envIntensity < day.daynight.envIntensity * 0.5 &&
        night.daynight.sunIntensity < day.daynight.sunIntensity * 0.2 &&
        night.daynight.fogColor !== day.daynight.fogColor &&
        night.daynight.fogFar < day.daynight.fogFar,
      label: 'ambiance propre à la map + nuit plus sombre (Romaniargues)',
      detail: `expo ${day.daynight.exposure}→${night.daynight.exposure}, env ${day.daynight.envIntensity}→${night.daynight.envIntensity}, soleil ${day.daynight.sunIntensity}→${night.daynight.sunIntensity}, fog ${day.daynight.fogColor}/${day.daynight.fogFar}→${night.daynight.fogColor}/${night.daynight.fogFar}`,
    });
    const lumDay = pngLuminance(shotDay);
    const lumNight = pngLuminance(shotNight);
    checks.push({
      ok: lumNight < lumDay * 0.7,
      label: 'capture nuit réellement plus sombre que jour (Romaniargues)',
      detail: `luminance ${lumDay.toFixed(1)} → ${lumNight.toFixed(1)}`,
    });
    return report('daynight romaniargues (phase 7)', checks, g.errors);
  } finally {
    await g.close();
  }
}

(async () => {
  let ok = true;
  ok = (await checkArena()) && ok;
  ok = (await checkRomaniargues()) && ok;
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('ERREUR harnais :', e);
  process.exit(2);
});
