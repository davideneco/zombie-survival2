/**
 * Moteur audio 100 % procédural (WebAudio, aucun fichier son) :
 * chaque effet est synthétisé à la volée — bruit filtré pour les
 * détonations, oscillateurs pour les impacts et clics de rechargement.
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;

  ensure(): void {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.45;
      this.master.connect(this.ctx.destination);
      const length = this.ctx.sampleRate;
      this.noise = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = this.noise.getChannelData(0);
      for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
  }

  private noiseSource(): AudioBufferSourceNode {
    const src = this.ctx!.createBufferSource();
    src.buffer = this.noise;
    return src;
  }

  gunshot(): void {
    this.ensure();
    const ctx = this.ctx!;
    const master = this.master!;
    const t = ctx.currentTime;

    // Corps de la détonation : bruit avec filtre qui s'assombrit
    const src = this.noiseSource();
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(3800, t);
    filter.frequency.exponentialRampToValueAtTime(500, t + 0.15);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.9, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
    src.connect(filter).connect(gain).connect(master);
    src.start(t);
    src.stop(t + 0.25);

    // Thump grave
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(140, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.7, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
    osc.connect(og).connect(master);
    osc.start(t);
    osc.stop(t + 0.16);
  }

  hit(): void {
    this.ensure();
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(1050, t);
    osc.frequency.exponentialRampToValueAtTime(760, t + 0.05);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.12, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
    osc.connect(g).connect(this.master!);
    osc.start(t);
    osc.stop(t + 0.08);
  }

  impact(): void {
    this.ensure();
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const src = this.noiseSource();
    const filter = ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = 1800;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.18, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    src.connect(filter).connect(g).connect(this.master!);
    src.start(t);
    src.stop(t + 0.07);
  }

  explosion(): void {
    this.ensure();
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const src = this.noiseSource();
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1200, t);
    filter.frequency.exponentialRampToValueAtTime(80, t + 0.5);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.85, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.7);
    src.connect(filter).connect(g).connect(this.master!);
    src.start(t);
    src.stop(t + 0.75);
  }

  reload(): void {
    this.ensure();
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const clicks: [number, number][] = [
      [0, 320],
      [0.18, 240],
      [1.2, 420],
    ];
    for (const [delay, freq] of clicks) {
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = freq;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + delay);
      g.gain.exponentialRampToValueAtTime(0.08, t + delay + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t + delay + 0.05);
      osc.connect(g).connect(this.master!);
      osc.start(t + delay);
      osc.stop(t + delay + 0.06);
    }
  }
}
