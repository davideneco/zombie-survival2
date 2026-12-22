import { SoundProfile } from '../weapon/WeaponConfig';

interface ProfileParams {
  crackFreq: number;
  crackGain: number;
  crackDecay: number;
  bodyFreq: number;
  bodyQ: number;
  bodyGain: number;
  bodyDecay: number;
  thumpStart: number;
  thumpEnd: number;
  thumpGain: number;
  thumpDecay: number;
  mechDelay: number;
  mechGain: number;
  reverbSend: number;
}

/** Profils de détonation par famille d'arme (data-driven, comme les armes). */
const PROFILES: Record<SoundProfile, ProfileParams> = {
  rifle: {
    crackFreq: 2800, crackGain: 1.0, crackDecay: 0.035,
    bodyFreq: 900, bodyQ: 0.7, bodyGain: 0.8, bodyDecay: 0.11,
    thumpStart: 170, thumpEnd: 48, thumpGain: 0.9, thumpDecay: 0.16,
    mechDelay: 0.045, mechGain: 0.14, reverbSend: 0.35,
  },
  pistol: {
    crackFreq: 3400, crackGain: 0.9, crackDecay: 0.03,
    bodyFreq: 1200, bodyQ: 0.8, bodyGain: 0.6, bodyDecay: 0.08,
    thumpStart: 200, thumpEnd: 70, thumpGain: 0.6, thumpDecay: 0.1,
    mechDelay: 0.035, mechGain: 0.1, reverbSend: 0.3,
  },
  shotgun: {
    crackFreq: 2000, crackGain: 1.0, crackDecay: 0.05,
    bodyFreq: 600, bodyQ: 0.6, bodyGain: 1.0, bodyDecay: 0.18,
    thumpStart: 120, thumpEnd: 40, thumpGain: 1.0, thumpDecay: 0.25,
    mechDelay: 0.08, mechGain: 0.18, reverbSend: 0.4,
  },
};

/**
 * Moteur audio procédural réaliste (WebAudio, aucun fichier son) :
 * - détonation en couches : crack supersonique (highpass), corps
 *   (bandpass), thump grave (sine sweep), mécanisme de culasse,
 *   slap-back d'arène (écho filtré retardé)
 * - réverbération à convolution avec une réponse impulsionnelle
 *   générée (bruit à décroissance exponentielle + premières réflexions)
 * - séquence de reload synchronisée avec la timeline d'animation :
 *   déverrouillage, chargeur qui sort, thunk de insertion, claquement,
 *   traction et double clac de la poignée de culasse
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private dry: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private noise: AudioBuffer | null = null;

  ensure(): void {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.5;
      this.master.connect(this.ctx.destination);

      this.dry = this.ctx.createGain();
      this.dry.gain.value = 1;
      this.dry.connect(this.master);

      // Réverbération : IR générée (arène fermée)
      this.convolver = this.ctx.createConvolver();
      this.convolver.buffer = this.makeIR(1.1, 3);
      const wet = this.ctx.createGain();
      wet.gain.value = 0.5;
      this.convolver.connect(wet);
      wet.connect(this.master);

      const length = this.ctx.sampleRate * 2;
      this.noise = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = this.noise.getChannelData(0);
      for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
  }

  /** Réponse impulsionnelle : bruit décroissant + premières réflexions des murs. */
  private makeIR(duration: number, decay: number): AudioBuffer {
    const ctx = this.ctx!;
    const rate = ctx.sampleRate;
    const len = Math.floor(rate * duration);
    const ir = ctx.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
      }
      const reflections: [number, number][] = [
        [17, 0.5],
        [31, 0.35],
        [53, 0.25],
        [79, 0.18],
      ];
      for (const [ms, amp] of reflections) {
        const idx = Math.floor((rate * ms) / 1000);
        if (idx < len) d[idx] += amp * (ch === 0 ? 1 : 0.8);
      }
    }
    return ir;
  }

  /** Route un node vers le signal sec + la réverbération (send). */
  private out(node: AudioNode, send = 0): void {
    node.connect(this.dry!);
    if (send > 0) {
      const s = this.ctx!.createGain();
      s.gain.value = send;
      node.connect(s);
      s.connect(this.convolver!);
    }
  }

  private env(g: GainNode, t: number, peak: number, decay: number): void {
    g.gain.setValueAtTime(Math.max(peak, 0.0001), t);
    g.gain.exponentialRampToValueAtTime(0.001, t + decay);
  }

  /** Bouffée de bruit filtré (avec sweep de fréquence optionnel). */
  private noiseHit(
    t: number,
    type: BiquadFilterType,
    freq: number,
    q: number,
    peak: number,
    decay: number,
    send = 0,
    delay = 0,
    freqEnd?: number,
  ): void {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(freq, t + delay);
    if (freqEnd !== undefined) {
      f.frequency.exponentialRampToValueAtTime(freqEnd, t + delay + decay);
    }
    if (q > 0) f.Q.value = q;
    const g = ctx.createGain();
    this.env(g, t + delay, peak, decay);
    src.connect(f);
    f.connect(g);
    this.out(g, send);
    src.start(t + delay);
    src.stop(t + delay + decay + 0.05);
  }

  /** Tone oscillateur avec sweep de fréquence. */
  private toneHit(
    t: number,
    type: OscillatorType,
    f0: number,
    f1: number,
    sweep: number,
    peak: number,
    decay: number,
    send = 0,
    delay = 0,
  ): void {
    const ctx = this.ctx!;
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t + delay);
    if (f1 !== f0) {
      osc.frequency.exponentialRampToValueAtTime(f1, t + delay + sweep);
    }
    const g = ctx.createGain();
    this.env(g, t + delay, peak, decay);
    osc.connect(g);
    this.out(g, send);
    osc.start(t + delay);
    osc.stop(t + delay + decay + 0.05);
  }

  /** Détonation en couches + mécanisme + slap-back d'arène. */
  gunshot(profile: SoundProfile = 'rifle'): void {
    this.ensure();
    const t = this.ctx!.currentTime;
    const p = PROFILES[profile];

    // Crack supersonique
    this.noiseHit(t, 'highpass', p.crackFreq, 0.7, p.crackGain, p.crackDecay, p.reverbSend);
    // Corps de la détonation
    this.noiseHit(t, 'bandpass', p.bodyFreq, p.bodyQ, p.bodyGain, p.bodyDecay, p.reverbSend);
    // Thump grave
    this.toneHit(t, 'sine', p.thumpStart, p.thumpEnd, 0.09, p.thumpGain, p.thumpDecay, p.reverbSend * 0.5);
    // Mécanisme : culasse qui se referme
    this.noiseHit(t, 'bandpass', 3200, 7, p.mechGain, 0.025, 0, p.mechDelay);
    this.toneHit(t, 'square', 2400, 1800, 0.02, p.mechGain * 0.3, 0.03, 0, p.mechDelay);
    // Slap-back : écho des murs de l'arène
    this.noiseHit(t, 'lowpass', 1100, 0.5, 0.22, 0.16, p.reverbSend * 0.6, 0.19);
  }

  /**
   * Séquence de reload synchronisée avec la timeline d'animation
   * (mêmes phases que Weapon.animateReload).
   */
  reloadSequence(duration: number): void {
    this.ensure();
    const t = this.ctx!.currentTime;
    const at = (phase: number): number => t + phase * duration;

    // 0.15 — bouton de déverrouillage du chargeur
    this.noiseHit(at(0.15), 'bandpass', 2500, 6, 0.18, 0.02);
    this.toneHit(at(0.15), 'square', 1900, 1500, 0.015, 0.05, 0.025);
    // 0.20 — chargeur qui sort (frottement descendant)
    this.noiseHit(at(0.2), 'lowpass', 900, 0.8, 0.1, 0.16, 0, 0, 250);
    // 0.72 — insertion : thunk grave + claquement
    this.noiseHit(at(0.72), 'lowpass', 600, 0.7, 0.4, 0.08, 0.15);
    this.toneHit(at(0.72), 'sine', 110, 55, 0.08, 0.35, 0.12, 0.1);
    this.noiseHit(at(0.72), 'bandpass', 1800, 5, 0.2, 0.03);
    // 0.80 — claquement de mise en place
    this.noiseHit(at(0.8), 'bandpass', 2200, 7, 0.22, 0.02);
    // 0.82 — traction de la poignée de culasse (raclement montant)
    this.noiseHit(at(0.82), 'bandpass', 1400, 3, 0.1, 0.14, 0, 0, 2600);
    // 0.93 — relâchement : double clac métallique
    this.noiseHit(at(0.93), 'bandpass', 2800, 9, 0.28, 0.025);
    this.noiseHit(at(0.93), 'bandpass', 2400, 9, 0.22, 0.025, 0, 0.045);
    this.toneHit(at(0.93), 'square', 2300, 1900, 0.03, 0.06, 0.05);
  }

  hit(): void {
    this.ensure();
    const t = this.ctx!.currentTime;
    this.toneHit(t, 'square', 1050, 760, 0.05, 0.12, 0.07);
  }

  impact(): void {
    this.ensure();
    const t = this.ctx!.currentTime;
    this.noiseHit(t, 'highpass', 1800, 0.7, 0.18, 0.06);
  }

  explosion(): void {
    this.ensure();
    const t = this.ctx!.currentTime;
    this.noiseHit(t, 'lowpass', 1200, 0.7, 0.85, 0.7, 0.4, 0, 80);
    this.toneHit(t, 'sine', 90, 35, 0.4, 0.5, 0.5, 0.3);
  }
}
