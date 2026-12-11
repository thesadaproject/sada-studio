/**
 * AudioWorklet processor for offline Quran recitation tracking.
 * Mixes incoming broadcast audio to mono, downsamples to 16 kHz via box-filter averaging decimation,
 * and posts ~100 ms (1600-sample) Float32Array chunks to the renderer thread.
 * When muted, drops incoming audio without emitting chunks.
 */
const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 1600;

class SadaRecitationProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE;
    this.out = new Float32Array(CHUNK_SAMPLES);
    this.outPos = 0;
    this.accSum = 0;
    this.accWeight = 0;
    this.muted = false;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && typeof data === "object" && typeof data.muted === "boolean") {
        this.muted = data.muted;
        if (this.muted) {
          this.outPos = 0;
          this.accSum = 0;
          this.accWeight = 0;
        }
      }
    };
  }

  emitSample(v) {
    this.out[this.outPos++] = v;
    if (this.outPos >= CHUNK_SAMPLES) {
      const chunk = this.out;
      this.out = new Float32Array(CHUNK_SAMPLES);
      this.outPos = 0;
      this.port.postMessage(chunk, [chunk.buffer]);
    }
  }

  process(inputs) {
    if (this.muted) return true;
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const numCh = input.length;
    const len = input[0].length;
    if (len === 0) return true;

    if (this.ratio === 1) {
      for (let i = 0; i < len; i++) {
        let s = 0;
        for (let c = 0; c < numCh; c++) s += input[c][i] || 0;
        this.emitSample(s / numCh);
      }
      return true;
    }

    const ratio = this.ratio;
    for (let i = 0; i < len; i++) {
      let sample = 0;
      for (let c = 0; c < numCh; c++) sample += input[c][i] || 0;
      sample /= numCh;

      let remaining = 1;
      while (remaining > 1e-9) {
        const need = ratio - this.accWeight;
        const take = remaining < need ? remaining : need;
        this.accSum += sample * take;
        this.accWeight += take;
        remaining -= take;
        if (this.accWeight >= ratio - 1e-9) {
          this.emitSample(this.accSum / ratio);
          this.accSum = 0;
          this.accWeight = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("sada-recitation-processor", SadaRecitationProcessor);
