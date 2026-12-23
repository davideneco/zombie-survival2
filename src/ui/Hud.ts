export class Hud {
  private readonly hud = document.getElementById('hud')!;
  private readonly crosshair = document.getElementById('crosshair')!;
  private readonly hitmarkerEl = document.getElementById('hitmarker')!;
  private readonly scoreEl = document.getElementById('score')!;
  private readonly timerEl = document.getElementById('timer')!;
  private readonly ammoMagEl = document.getElementById('ammo-mag')!;
  private readonly ammoReserveEl = document.getElementById('ammo-reserve')!;
  private readonly reloadEl = document.getElementById('reload-indicator')!;
  private readonly healthFill = document.getElementById('health-fill')!;
  private readonly damageFlashEl = document.getElementById('damage-flash')!;
  private readonly overlay = document.getElementById('overlay')!;
  private readonly overlayTitle = document.getElementById('overlay-title')!;
  private readonly overlayText = document.getElementById('overlay-text')!;
  private readonly overlayButton = document.getElementById('overlay-button')!;

  private hitmarkerTimer: number | undefined;
  private damageTimer: number | undefined;
  private lastSpread = '';
  private lastCrosshairOpacity = -1;
  private lastHealthWidth = '';

  setAmmo(mag: number, reserve: number): void {
    this.ammoMagEl.textContent = String(mag);
    this.ammoReserveEl.textContent = String(reserve);
    this.ammoMagEl.style.color = mag <= 5 ? '#ff6666' : '#ffffff';
  }

  setScore(score: number): void {
    this.scoreEl.textContent = `SCORE ${score}`;
  }

  setTime(seconds: number): void {
    this.timerEl.textContent = String(Math.max(Math.ceil(seconds), 0));
    this.timerEl.style.color = seconds <= 10 ? '#ff6666' : '#ffffff';
  }

  setSpread(px: number): void {
    // Écriture DOM uniquement si la valeur change réellement (elle est
    // mise à jour à chaque frame) — évite les recalculs de style inutiles.
    const v = px.toFixed(1);
    if (v === this.lastSpread) return;
    this.lastSpread = v;
    this.crosshair.style.setProperty('--spread', `${v}px`);
  }

  /**
   * Opacité du réticule pilotée en continu par le jeu (fondu ADS lié à la
   * montée de l'arme). Pas de transition CSS : la valeur est déjà lissée
   * côté JS, une transition redémarrerait à chaque frame et ferait
   * "glisser" le réticule.
   */
  setCrosshairOpacity(opacity: number): void {
    const o = Math.round(opacity * 100) / 100;
    if (o === this.lastCrosshairOpacity) return;
    this.lastCrosshairOpacity = o;
    this.crosshair.style.opacity = String(o);
  }

  hitmarker(kill: boolean, headshot = false): void {
    this.hitmarkerEl.classList.add('show');
    // Headshot : marqueur doré ; kill : rouge ; touche normale : blanc
    this.hitmarkerEl.style.color = kill ? '#ff4444' : headshot ? '#ffd24a' : '#ffffff';
    window.clearTimeout(this.hitmarkerTimer);
    this.hitmarkerTimer = window.setTimeout(() => {
      this.hitmarkerEl.classList.remove('show');
    }, 130);
  }

  setReloading(active: boolean): void {
    this.reloadEl.classList.toggle('hidden', !active);
  }

  setHealth(hp: number, max: number): void {
    const ratio = Math.max(hp / max, 0);
    // Écriture DOM uniquement si la valeur change (sync à chaque frame).
    const w = `${(ratio * 100).toFixed(1)}%`;
    if (w === this.lastHealthWidth) return;
    this.lastHealthWidth = w;
    this.healthFill.style.width = w;
    this.healthFill.classList.toggle('low', ratio <= 0.3);
  }

  /** Flash rouge plein écran quand le joueur prend un coup. */
  damageFlash(): void {
    this.damageFlashEl.classList.add('show');
    window.clearTimeout(this.damageTimer);
    this.damageTimer = window.setTimeout(() => {
      this.damageFlashEl.classList.remove('show');
    }, 120);
  }

  showHud(visible: boolean): void {
    this.hud.classList.toggle('hidden', !visible);
  }

  showOverlay(title: string, text: string, button: string): void {
    this.overlayTitle.textContent = title;
    this.overlayText.textContent = text;
    this.overlayButton.textContent = button;
    this.overlay.classList.remove('hidden');
  }

  hideOverlay(): void {
    this.overlay.classList.add('hidden');
  }

  onButton(cb: () => void): void {
    this.overlayButton.addEventListener('click', cb);
  }
}
