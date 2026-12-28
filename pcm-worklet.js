/**
 * AudioWorklet processor that captures mono Float32 PCM frames off the main thread
 * so Vox sends deterministic RIFF WAV audio rather than fragmented Chromium WebM.
 */
class VoxPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._active = true;
    this.port.onmessage = (event) => {
      if (event.data?.type === "stop") {
        this._active = false;
      }
    };
  }

  process(inputs) {
    if (!this._active) return false;
    const input = inputs[0];
    if (!input || input.length === 0) return true;

    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) return true;

    let mono;
    if (input.length === 1) {
      mono = new Float32Array(ch0);
    } else {
      const chCount = input.length;
      mono = new Float32Array(ch0.length);
      for (let i = 0; i < ch0.length; i++) {
        let sum = 0;
        for (let c = 0; c < chCount; c++) {
          sum += input[c][i] || 0;
        }
        mono[i] = sum / chCount;
      }
    }

    this.port.postMessage(mono, [mono.buffer]);
    return true;
  }
}

registerProcessor("vox-pcm-processor", VoxPcmProcessor);
