/** The part of sherpa-onnx-node that is used: the package ships no types. */
declare module "sherpa-onnx-node" {
  export interface OfflineStream {
    acceptWaveform(sound: { samples: Float32Array; sampleRate: number }): void;
  }
  export interface OfflineRecognizer {
    createStream(): OfflineStream;
    decodeAsync(stream: OfflineStream): Promise<{ text: string; tokens: string[]; timestamps: number[] }>;
  }
  const sherpa: {
    OfflineRecognizer: {
      createAsync(config: { modelConfig: { nemoCtc: { model: string }; tokens: string; numThreads: number } }): Promise<OfflineRecognizer>;
    };
  };
  export default sherpa;
}

declare module "@echogarden/fvad-wasm" {
  export interface Fvad {
    _fvad_new(): number;
    _fvad_set_mode(vad: number, mode: number): number;
    _fvad_set_sample_rate(vad: number, rate: number): number;
    _fvad_process(vad: number, frame: number, samples: number): number;
    _malloc(bytes: number): number;
    HEAP16: Int16Array;
  }
  export default function load(): Promise<Fvad>;
}
