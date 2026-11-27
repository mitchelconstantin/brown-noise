/**
 * Real-time stereo Gaussian brown noise AudioWorkletProcessor.
 * Generates continuous, non-repeating brown noise sample-by-sample so there is
 * no looping buffer and zero boundary click/tick on any device or sample rate.
 */
class BrownNoiseProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.stopped = false;
    this.port.onmessage = (event) => {
      if (event.data === 'stop') {
        this.stopped = true;
      }
    };

    const dt = 1 / sampleRate;
    const rc = 1 / (2 * Math.PI * 20); // 20 Hz DC blocker
    this.alphaHP = rc / (rc + dt);

    this.l = 0;
    this.r = 0;
    this.prevXL = 0;
    this.prevYL = 0;
    this.prevXR = 0;
    this.prevYR = 0;

    // Warm up integrator & DC blocker into steady state so sample 0 has no transient
    const warmup = Math.floor(sampleRate * 0.5);
    for (let i = 0; i < warmup; i++) {
      this.stepChannel(true);
      this.stepChannel(false);
    }
  }

  gaussianRandom() {
    // Sum of 3 uniforms scaled by 2 gives unit variance (std dev = 1.0) with
    // zero transcendental math (log/sqrt/cos) for minimal battery drain.
    return 2.0 * (Math.random() + Math.random() + Math.random() - 1.5);
  }

  stepChannel(isLeft) {
    const g = this.gaussianRandom();
    if (isLeft) {
      this.l = (this.l + 0.02 * g) / 1.02;
      const y = this.alphaHP * (this.prevYL + this.l - this.prevXL);
      this.prevXL = this.l;
      this.prevYL = y;
      return y;
    } else {
      this.r = (this.r + 0.02 * g) / 1.02;
      const y = this.alphaHP * (this.prevYR + this.r - this.prevXR);
      this.prevXR = this.r;
      this.prevYR = y;
      return y;
    }
  }

  softLimit(x) {
    const scaled = x * 1.55;
    if (scaled > 0.85) {
      return 0.85 + 0.1 * Math.tanh((scaled - 0.85) * 10);
    }
    if (scaled < -0.85) {
      return -0.85 - 0.1 * Math.tanh((-scaled - 0.85) * 10);
    }
    return scaled;
  }

  process(inputs, outputs) {
    if (this.stopped) return false;

    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;

    for (let i = 0; i < frames; i++) {
      outL[i] = this.softLimit(this.stepChannel(true));
      if (outR) {
        outR[i] = this.softLimit(this.stepChannel(false));
      }
    }

    return true;
  }
}

registerProcessor('brown-noise-processor', BrownNoiseProcessor);
