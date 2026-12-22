export class Hud {
  private readonly hud = document.getElementById('hud')!;
  private readonly crosshair = document.getElementById('crosshair')!;
  private readonly hitmarkerEl = document.getElementById('hitmarker')!;
  private readonly scoreEl = document.getElementById('score')!;
  private readonly timerEl = document.getElementById('timer')!;
  private readonly ammoMagEl = document.getElementById('ammo-mag')!;
  private readonly ammoReserveEl = document.getElementById('ammo-reserve')!;
  private readonly reloadEl = document.getElementById('reload-indicator')!;
  private readonly overlay = document.getElementById('overlay')!;
  private readonly overlayTitle = document.getElementById('overlay-title')!;
  private readonly overlayText = document.getElementById('overlay-text')!;
  private readonly overlayButton = document.getElementById('overlay-button')!;

  private hitmarkerTimer: number | undefined;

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
    this.crosshair.style.setProperty('--spread', `${px.toFixed(1)}px`);
  }

  setCrosshairVisible(visible: boolean): void {
    this.crosshair.style.opacity = visible ? '1' : '0';
  }

  hitmarker(kill: boolean): void {
    this.hitmarkerEl.classList.add('show');
    this.hitmarkerEl.style.color = kill ? '#ff4444' : '#ffffff';
    window.clearTimeout(this.hitmarkerTimer);
    this.hitmarkerTimer = window.setTimeout(() => {
      this.hitmarkerEl.classList.remove('show');
    }, 130);
  }

  setReloading(active: boolean): void {
    this.reloadEl.classList.toggle('hidden', !active);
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
