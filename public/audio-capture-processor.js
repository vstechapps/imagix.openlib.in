const chunkSize = 4096;

class AudioLoopCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(chunkSize);
    this.offset = 0;
    this.port.onmessage = ({ data }) => {
      if (data?.type !== 'flush') return;
      this.flushSamples();
      this.port.postMessage({ type: 'flushed' });
    };
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    if (input) {
      let inputOffset = 0;
      while (inputOffset < input.length) {
        const count = Math.min(chunkSize - this.offset, input.length - inputOffset);
        this.samples.set(input.subarray(inputOffset, inputOffset + count), this.offset);
        this.offset += count;
        inputOffset += count;
        if (this.offset === chunkSize) this.flushSamples();
      }
    }

    for (const channel of outputs[0] || []) channel.fill(0);
    return true;
  }

  flushSamples() {
    if (this.offset === 0) return;
    const samples = this.samples.slice(0, this.offset);
    this.port.postMessage({ type: 'samples', samples: samples.buffer }, [samples.buffer]);
    this.samples = new Float32Array(chunkSize);
    this.offset = 0;
  }
}

registerProcessor('audio-loop-capture', AudioLoopCaptureProcessor);
