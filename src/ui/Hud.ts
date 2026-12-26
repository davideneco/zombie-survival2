import type { DayNightMode } from '../core/DayNight';

export class Hud {
  private readonly hud = document.getElementById('hud')!;
  private readonly crosshair = document.getElementById('crosshair')!;
  private readonly hitmarkerEl = document.getElementById('hitmarker')!;
  private readonly scoreEl = document.getElementById('score')!;
  private readonly clockEl = document.getElementById('clock')!;
  private readonly dayNightSelector = document.getElementById('daynight-selector')!;
  private readonly waveTitleEl = document.getElementById('wave-title')!;
  private readonly waveSubEl = document.getElementById('wave-sub')!;
  private readonly ammoMagEl = document.getElementById('ammo-mag')!;
  private readonly ammoReserveEl = document.getElementById('ammo-reserve')!;
  private readonly weaponNameEl = document.getElementById('weapon-name')!;
  private readonly reloadEl = document.getElementById('reload-indicator')!;
  private readonly healthFill = document.getElementById('health-fill')!;
  private readonly healthText = document.getElementById('health-text')!;
  private readonly damageFlashEl = document.getElementById('damage-flash')!;
  private readonly coopNoticeEl = document.getElementById('coop-notice')!;
  private readonly overlay = document.getElementById('overlay')!;
  private readonly overlayTitle = document.getElementById('overlay-title')!;
  private readonly overlayText = document.getElementById('overlay-text')!;
  private readonly overlayButton = document.getElementById('overlay-button')!;

  private hitmarkerTimer: number | undefined;
  private damageTimer: number | undefined;
  private coopTimer: number | undefined;
  private lastSpread = '';
  private lastCrosshairOpacity = -1;
  private lastHealthWidth = '';
  private lastHealthLabel = '';
  private lastWeaponName = '';
  private lastClock = '';

  /** Horloge du cycle jour/nuit (discrète, sous le score) — écriture DOM
   *  uniquement si la minute affichée change. */
  setClock(label: string): void {
    if (label === this.lastClock) return;
    this.lastClock = label;
    this.clockEl.textContent = label;
  }

  /** Branchement du sélecteur jour/nuit de l'overlay (menu/pause). */
  onDayNightMode(cb: (mode: DayNightMode) => void): void {
    this.dayNightSelector.querySelectorAll<HTMLElement>('[data-dn]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        cb(el.dataset.dn as DayNightMode);
      });
    });
  }

  /** Surbrillance de l'option jour/nuit active dans le sélecteur. */
  setDayNightMode(mode: DayNightMode): void {
    this.dayNightSelector.querySelectorAll<HTMLElement>('[data-dn]').forEach((el) => {
      el.classList.toggle('selected', el.dataset.dn === mode);
    });
  }

  /** Nom de l'arme active (switch 1/2/molette) — écriture DOM si changement. */
  setWeaponName(name: string): void {
    if (name === this.lastWeaponName) return;
    this.lastWeaponName = name;
    this.weaponNameEl.textContent = name;
  }

  setAmmo(mag: number, reserve: number): void {
    this.ammoMagEl.textContent = String(mag);
    this.ammoReserveEl.textContent = String(reserve);
    this.ammoMagEl.style.color = mag <= 5 ? '#ff6666' : '#ffffff';
  }

  setScore(score: number): void {
    this.scoreEl.textContent = `SCORE ${score}`;
  }

  /** Affichage de la vague courante : titre + zombies restants. */
  setWave(wave: number, remaining: number): void {
    this.waveTitleEl.textContent = `VAGUE ${wave}`;
    this.waveSubEl.textContent =
      remaining > 0 ? `${remaining} restant${remaining > 1 ? 's' : ''}` : 'Vague terminée !';
    this.waveSubEl.style.color = remaining > 0 ? '#ffcc66' : '#7ee787';
  }

  /** Compte à rebours entre deux vagues. */
  setWaveIntermission(nextWave: number, seconds: number): void {
    this.waveTitleEl.textContent = `VAGUE ${nextWave}`;
    this.waveSubEl.textContent = `arrive dans ${Math.max(Math.ceil(seconds), 0)}…`;
    this.waveSubEl.style.color = '#9fb2c8';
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
    const label = `${Math.max(Math.ceil(hp), 0)} PV`;
    if (label !== this.lastHealthLabel) {
      this.lastHealthLabel = label;
      this.healthText.textContent = label;
    }
    this.healthFill.classList.toggle('low', ratio <= 0.3);
    if (w === this.lastHealthWidth) return;
    this.lastHealthWidth = w;
    this.healthFill.style.width = w;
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

  /**
   * Message transitoire co-op (phase 8) : connexion/déconnexion du
   * coéquipier. Affiché ~4 s au-dessus du centre de l'écran.
   */
  coopNotice(text: string): void {
    this.coopNoticeEl.textContent = text;
    this.coopNoticeEl.classList.add('show');
    window.clearTimeout(this.coopTimer);
    this.coopTimer = window.setTimeout(() => {
      this.coopNoticeEl.classList.remove('show');
    }, 4000);
  }

  /**
   * Indicateur co-op PERSISTANT (phase 8 robustesse) : « reconnexion… »
   * tant que la reconnexion automatique n'a pas abouti. `null` masque
   * l'indicateur. Contrairement à coopNotice, pas de masquage temporisé.
   */
  coopStatus(text: string | null): void {
    window.clearTimeout(this.coopTimer);
    if (text === null) {
      this.coopNoticeEl.classList.remove('show');
      return;
    }
    this.coopNoticeEl.textContent = text;
    this.coopNoticeEl.classList.add('show');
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
