export class Input {
  readonly keys = new Set<string>();
  mouseDown = false;
  rightDown = false;
  locked = false;

  onLockChange: (locked: boolean) => void = () => {};
  onLockError: () => void = () => {};

  /** Appuis "lattchés" : mémorisés jusqu'à consommation (pas de perte à bas fps). */
  private readonly pressed = new Set<string>();
  private mousePressed = false;
  /** Cumul de molette lattché (même principe que `pressed`) : >0 bas, <0 haut. */
  private wheelDelta = 0;

  private dx = 0;
  private dy = 0;

  /**
   * Mode test (headless Puppeteer / ?nolock=1) : ne JAMAIS capturer la
   * vraie souris. navigator.webdriver est true sous Puppeteer — sans ce
   * garde-fou, un navigateur de test visible à l'écran pourrait confiner
   * le curseur de l'utilisateur (bug Chrome/Windows du carré en haut à
   * gauche après exitPointerLock).
   */
  private readonly noLock =
    typeof navigator !== 'undefined' &&
    (navigator.webdriver || new URLSearchParams(location.search).has('nolock'));

  constructor(private readonly canvas: HTMLCanvasElement) {
    window.addEventListener('keydown', (e) => {
      if (!this.locked) return;
      this.keys.add(e.code);
      if (!e.repeat) this.pressed.add(e.code);
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
        e.preventDefault();
      }
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.releaseAll());

    document.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      this.dx += e.movementX;
      this.dy += e.movementY;
    });
    document.addEventListener('mousedown', (e) => {
      if (!this.locked) return;
      if (e.button === 0) {
        this.mouseDown = true;
        this.mousePressed = true;
      }
      if (e.button === 2) this.rightDown = true;
    });
    document.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.mouseDown = false;
      if (e.button === 2) this.rightDown = false;
    });
    document.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener(
      'wheel',
      (e) => {
        if (!this.locked) return;
        this.wheelDelta += Math.sign(e.deltaY);
      },
      { passive: true },
    );

    document.addEventListener('pointerlockchange', () => {
      if (this.noLock) return; // mode test : on ignore les vrais événements
      this.locked = document.pointerLockElement === this.canvas;
      if (!this.locked) this.releaseAll();
      this.onLockChange(this.locked);
    });
    document.addEventListener('pointerlockerror', () => this.onLockError());
  }

  private releaseAll(): void {
    this.keys.clear();
    this.pressed.clear();
    this.mouseDown = false;
    this.mousePressed = false;
    this.rightDown = false;
    this.wheelDelta = 0;
  }

  consumeMouseDelta(): { x: number; y: number } {
    const d = { x: this.dx, y: this.dy };
    this.dx = 0;
    this.dy = 0;
    return d;
  }

  /** Consomme un appui de touche (edge-latch) : true une seule fois par appui. */
  consumePressed(code: string): boolean {
    if (!this.pressed.has(code)) return false;
    this.pressed.delete(code);
    return true;
  }

  /** Consomme un clic gauche (edge-latch) : true une seule fois par clic. */
  consumeClick(): boolean {
    if (!this.mousePressed) return false;
    this.mousePressed = false;
    return true;
  }

  /**
   * Consomme le cumul de molette (edge-latch) : >0 vers le bas, <0 vers le
   * haut, 0 si rien. Le cumul évite de perdre des crans à bas fps.
   */
  consumeWheel(): number {
    const d = this.wheelDelta;
    this.wheelDelta = 0;
    return d;
  }

  requestLock(): void {
    if (this.noLock) {
      // Mode test : simule la capture sans toucher à la vraie souris.
      this.locked = true;
      this.onLockChange(true);
      return;
    }
    try {
      const result = this.canvas.requestPointerLock() as unknown;
      if (result instanceof Promise) result.catch(() => this.onLockError());
    } catch {
      this.onLockError();
    }
  }
}
