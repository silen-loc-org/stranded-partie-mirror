// Synthesised sound for Pale Horde: gunfire, groans, the shop till, the camp clock, and the
// world around the camp (wind, the fire, crickets, the horde out in the fog, crows).
// No audio files, only WebAudio oscillators and filtered noise.

export type Sfx =
  | "pistol" | "smg" | "shotgun" | "rifle" | "flame" | "sniper" | "launcher" | "minigun" | "rail"
  | "boom" | "hit" | "head" | "kill" | "hurt" | "reload" | "empty" | "swap" | "groan" | "swipe"
  | "till" | "chime" | "deny" | "wave" | "clear" | "down" | "revive" | "whistle" | "spin"
  | "skitter" | "gurgle" | "spit" | "splat" | "bloat" | "pop" | "bellow" | "scream" | "clank";

export class Audio {
  private ctx: AudioContext | null = null;
  private noise: AudioBuffer | null = null;
  private master: GainNode | null = null;
  private wind: GainNode | null = null;
  private fire: GainNode | null = null;
  private crackAt = 0;
  private cricketAt = 0;
  private farAt = 0;
  private crowAt = 0;
  private crickets = 1;
  muted: boolean;

  constructor() {
    let muted = false;
    try {
      muted = localStorage.getItem("horde.muted") === "1";
    } catch {
      // storage unavailable
    }
    this.muted = muted;
  }

  /** Must be called from a user gesture. */
  unlock(): void {
    if (this.ctx) {
      void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.4;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 6;
    this.master.connect(comp).connect(ctx.destination);
    const len = ctx.sampleRate * 2;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    // A low wind across the field, always on.
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 380;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.07;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 160;
    lfo.connect(lfoGain).connect(lp.frequency);
    this.wind = ctx.createGain();
    this.wind.gain.value = 0.11;
    src.connect(lp).connect(this.wind).connect(this.master);
    src.start();
    lfo.start();
    // The camp fire's low roar, loud only close to it (see ambient()).
    const roar = ctx.createBufferSource();
    roar.buffer = this.noise;
    roar.loop = true;
    roar.playbackRate.value = 0.7;
    const rlp = ctx.createBiquadFilter();
    rlp.type = "lowpass";
    rlp.frequency.value = 520;
    this.fire = ctx.createGain();
    this.fire.gain.value = 0;
    roar.connect(rlp).connect(this.fire).connect(this.master);
    roar.start();
    this.crowAt = ctx.currentTime + 12 + Math.random() * 20;
  }

  /**
   * The world's own sounds, every frame: the fire roars and crackles as you come near it
   * (`fire` is your distance from it), crickets sing between waves and fall quiet during one,
   * the horde groans far out in the fog while a wave is on, and now and then a crow calls.
   */
  ambient(dt: number, wave: boolean, fire: number): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.fire) return;
    const t = ctx.currentTime;
    const near = Math.max(0, 1 - fire / 9);
    this.fire.gain.setTargetAtTime(near * near * 0.22, t, 0.25);
    if (t > this.crackAt) {
      this.crackAt = t + 0.04 + Math.random() * (0.12 + 0.5 * (1 - near));
      if (near > 0.05) this.hiss(2200 + Math.random() * 3500, 2.5, 0.015 + Math.random() * 0.035, 0.35 * near * near * (0.3 + Math.random() * 0.7), "bandpass", 0, undefined, this.out(Math.random() * 0.6 - 0.3));
    }
    this.crickets += ((wave ? 0 : 1) - this.crickets) * Math.min(1, dt * (wave ? 1.5 : 0.25));
    if (t > this.cricketAt) {
      this.cricketAt = t + 0.18 + Math.random() * 0.8;
      if (this.crickets > 0.05) {
        const out = this.out(Math.random() * 1.6 - 0.8);
        const f = 4100 + Math.random() * 700;
        const n = 2 + Math.floor(Math.random() * 3);
        for (let i = 0; i < n; i++) this.tone("sine", f, f * 0.98, 0.028, 0.06 * this.crickets, i * 0.05, out);
      }
    }
    if (wave && t > this.farAt) {
      this.farAt = t + 2 + Math.random() * 5;
      // A groan from far off: low, long and muffled.
      const out = this.out(Math.random() * 1.8 - 0.9, 380);
      const f = 52 + Math.random() * 40;
      const dur = 1.4 + Math.random() * 1.2;
      this.tone("sawtooth", f, f * 0.72, dur, 0.09, 0, out);
      this.hiss(240 + Math.random() * 120, 4, dur * 0.8, 0.12, "bandpass", 0.1, undefined, out);
    }
    if (t > this.crowAt) {
      this.crowAt = t + 22 + Math.random() * 40;
      const out = this.out(Math.random() * 1.6 - 0.8, 2600);
      const n = 2 + Math.floor(Math.random() * 2);
      for (let i = 0; i < n; i++) {
        const f = 640 + Math.random() * 120;
        this.tone("sawtooth", f, f * 0.72, 0.17, 0.028, i * 0.34, out);
        this.hiss(1400, 2, 0.14, 0.05, "bandpass", i * 0.34, undefined, out);
      }
    }
  }

  /** A way to the speakers from somewhere around you: panned left or right, optionally muffled. */
  private out(pan: number, lowpass = 0): AudioNode {
    const ctx = this.ctx!;
    const p = ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    p.connect(this.master!);
    if (!lowpass) return p;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = lowpass;
    lp.connect(p);
    return lp;
  }

  toggle(): void {
    this.muted = !this.muted;
    try {
      localStorage.setItem("horde.muted", this.muted ? "1" : "0");
    } catch {
      // ignore
    }
    if (this.master) this.master.gain.value = this.muted ? 0 : 0.4;
  }

  private tone(type: OscillatorType, f0: number, f1: number, dur: number, vol: number, delay = 0, out: AudioNode = this.master!): void {
    const ctx = this.ctx!;
    const t = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g).connect(out);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  private hiss(freq: number, q: number, dur: number, vol: number, type: BiquadFilterType = "bandpass", delay = 0, f1?: number, out: AudioNode = this.master!): void {
    const ctx = this.ctx!;
    const t = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.setValueAtTime(freq, t);
    if (f1) filter.frequency.exponentialRampToValueAtTime(f1, t + dur);
    filter.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter).connect(g).connect(out);
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.02);
  }

  play(sfx: Sfx, volume = 1): void {
    if (!this.ctx || this.muted || volume <= 0.02) return;
    const v = Math.min(1, volume);
    const j = 0.92 + Math.random() * 0.16;
    switch (sfx) {
      case "pistol":
        this.hiss(2200 * j, 0.7, 0.12, 0.7 * v);
        this.tone("triangle", 260 * j, 70, 0.1, 0.35 * v);
        break;
      case "smg":
        this.hiss(2600 * j, 0.9, 0.07, 0.5 * v);
        this.tone("square", 180 * j, 60, 0.05, 0.12 * v);
        break;
      case "shotgun":
        this.hiss(900 * j, 0.5, 0.35, 1 * v, "lowpass");
        this.tone("sine", 110, 38, 0.3, 0.7 * v);
        this.hiss(3200, 0.8, 0.08, 0.4 * v);
        break;
      case "rifle":
        this.hiss(1700 * j, 0.6, 0.14, 0.75 * v);
        this.tone("triangle", 160 * j, 50, 0.12, 0.45 * v);
        break;
      case "flame":
        this.hiss(700 * j, 0.4, 0.14, 0.22 * v, "lowpass");
        break;
      case "sniper":
        this.hiss(1200, 0.5, 0.5, 0.9 * v, "lowpass", 0, 200);
        this.tone("sine", 140, 34, 0.45, 0.8 * v);
        this.hiss(4200, 1.2, 0.12, 0.5 * v);
        break;
      case "launcher":
        this.tone("sine", 240, 80, 0.16, 0.6 * v);
        this.hiss(500, 1, 0.12, 0.4 * v);
        break;
      case "minigun":
        this.hiss(2400 * j, 1, 0.05, 0.38 * v);
        this.tone("square", 120 * j, 70, 0.04, 0.1 * v);
        break;
      case "spin":
        this.tone("sawtooth", 60, 240, 0.45, 0.05 * v);
        break;
      case "skitter":
        // A crawler's nails on the ground.
        for (let i = 0; i < 5; i++) this.hiss(3200 + Math.random() * 1500, 4, 0.03, 0.18 * v, "bandpass", i * (0.05 + Math.random() * 0.04));
        break;
      case "gurgle":
        this.tone("sine", 140 * j, 90, 0.5, 0.08 * v);
        for (let i = 0; i < 4; i++) this.tone("sine", 300 + Math.random() * 200, 200, 0.06, 0.05 * v, i * 0.09);
        break;
      case "spit":
        this.hiss(900 * j, 3, 0.2, 0.3 * v, "bandpass", 0, 2400);
        this.tone("sine", 260, 120, 0.12, 0.08 * v);
        break;
      case "splat":
        this.hiss(700, 1.5, 0.3, 0.35 * v, "lowpass");
        this.hiss(2600, 2, 0.5, 0.12 * v, "bandpass", 0.05, 1200);
        break;
      case "bloat":
        this.tone("sawtooth", 55 * j, 45, 1.1, 0.06 * v);
        this.tone("sine", 110 * j, 80, 0.9, 0.05 * v, 0.1);
        break;
      case "pop":
        this.hiss(400, 1, 0.5, 0.6 * v, "lowpass");
        this.tone("sine", 90, 35, 0.35, 0.3 * v);
        this.hiss(1800, 1, 1.2, 0.15 * v, "bandpass", 0.1, 600);
        break;
      case "bellow":
        this.tone("sawtooth", 62 * j, 48, 1.2, 0.1 * v);
        this.tone("square", 93 * j, 70, 1.0, 0.04 * v);
        this.hiss(260, 3, 1.0, 0.12 * v, "lowpass");
        break;
      case "scream": {
        // A thin, rising shriek with a ragged edge.
        const f = 900 * j;
        this.tone("sawtooth", f, f * 1.6, 0.9, 0.05 * v);
        this.tone("square", f * 1.5, f * 2.1, 0.8, 0.025 * v, 0.05);
        this.hiss(2800, 3, 0.9, 0.18 * v, "bandpass", 0, 4200);
        break;
      }
      case "clank":
        this.tone("square", 1250 * j, 1100, 0.05, 0.08 * v);
        this.tone("triangle", 2400 * j, 2300, 0.18, 0.06 * v);
        break;
      case "rail":
        this.tone("sawtooth", 1800, 90, 0.6, 0.22 * v);
        this.tone("sine", 3200, 600, 0.3, 0.18 * v);
        this.hiss(6000, 1, 0.4, 0.3 * v, "highpass");
        break;
      case "boom":
        this.hiss(260, 0.5, 1.1, 1 * v, "lowpass", 0, 60);
        this.tone("sine", 90, 28, 0.9, 0.9 * v);
        break;
      case "hit":
        this.tone("square", 1400, 1100, 0.04, 0.06 * v);
        break;
      case "head":
        this.tone("triangle", 1900, 1900, 0.07, 0.12 * v);
        this.tone("triangle", 2850, 2850, 0.09, 0.08 * v, 0.04);
        break;
      case "kill":
        this.tone("triangle", 880, 880, 0.06, 0.1 * v);
        this.tone("triangle", 1320, 1320, 0.1, 0.1 * v, 0.05);
        break;
      case "hurt":
        this.tone("sine", 160, 50, 0.25, 0.55 * v);
        this.hiss(700, 0.8, 0.18, 0.5 * v);
        break;
      case "reload":
        this.tone("square", 900, 700, 0.03, 0.08 * v);
        this.tone("square", 600, 500, 0.04, 0.08 * v, 0.18);
        this.hiss(3000, 2, 0.06, 0.2 * v, "bandpass", 0.32);
        break;
      case "empty":
        this.tone("square", 1200, 1100, 0.02, 0.06 * v);
        break;
      case "swap":
        this.hiss(2600, 2, 0.08, 0.18 * v);
        break;
      case "groan": {
        const f = (70 + Math.random() * 50) * j;
        this.tone("sawtooth", f, f * 0.7, 0.9 + Math.random() * 0.6, 0.06 * v);
        this.hiss(500 + Math.random() * 300, 6, 0.8, 0.12 * v);
        break;
      }
      case "swipe":
        this.hiss(1400, 1, 0.18, 0.4 * v, "bandpass", 0, 400);
        break;
      case "till":
        // A cash drawer sliding out and its bell.
        this.hiss(1800, 2, 0.12, 0.25 * v, "bandpass");
        this.tone("square", 220, 180, 0.05, 0.05 * v, 0.1);
        this.tone("triangle", 1568, 1568, 0.25, 0.12 * v, 0.14);
        this.tone("triangle", 2093, 2093, 0.4, 0.12 * v, 0.22);
        break;
      case "chime":
        // The camp clock strikes: the next wave is coming.
        [659, 523, 587, 392].forEach((f, i) => this.tone("sine", f, f, 0.9, 0.16 * v, i * 0.32));
        break;
      case "deny":
        this.tone("square", 150, 120, 0.1, 0.06 * v);
        break;
      case "wave":
        // A low horn from the dark.
        this.tone("sawtooth", 98, 92, 1.6, 0.09 * v);
        this.tone("sawtooth", 147, 140, 1.6, 0.06 * v);
        this.hiss(300, 2, 1.4, 0.15 * v, "lowpass");
        break;
      case "clear":
        [392, 523, 659, 784].forEach((f, i) => this.tone("triangle", f, f, 0.35, 0.1 * v, i * 0.1));
        break;
      case "down":
        this.tone("sawtooth", 220, 40, 1.2, 0.14 * v);
        break;
      case "revive":
        [523, 784, 1046].forEach((f, i) => this.tone("sine", f, f * 1.01, 0.4, 0.14 * v, i * 0.08));
        break;
      case "whistle":
        this.tone("sine", 2400, 700, 1.2, 0.05 * v);
        break;
    }
  }
}
