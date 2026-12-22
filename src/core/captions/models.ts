/**
 * The files of the captions, at pinned revisions. Nothing is shipped with the application: they are fetched once into
 * its data folder. Same layout as the server's (`sada/captions/models.py`): one `<owner>__<repository>` per model.
 */
export interface ModelFile {
  /** Path in the models folder. */
  path: string;
  url: string;
  sha256: string;
  size: number;
  /** `nemo`: completed with the description sherpa-onnx reads. `archive`: a program to unpack beside. */
  finish?: "nemo" | "archive";
}

const hf = (repository: string, revision: string, file: string) => ({
  folder: repository.replace("/", "__"),
  url: `https://huggingface.co/${repository}/resolve/${revision}/${file}`,
});

/** NVIDIA's Arabic FastConformer (CC BY 4.0), ONNX export by OpenVoiceOS. */
const ARABIC = ["OpenVoiceOS-Model-Exports/stt_ar_fastconformer_hybrid_large_pc_v1.0_onnx", "41ddc50c387c4b0f94cdc3c781f33f177fdf19ff"] as const;
/** OpenAI's Whisper (MIT), ONNX exports of the sherpa-onnx project. */
const TINY = ["csukuangfj/sherpa-onnx-whisper-tiny", "65176e2deb88badc814a94058666cadccc29b61c"] as const;
const SMALL = ["csukuangfj/sherpa-onnx-whisper-small", "8f3c18b358db4d1f2fc1eae49d75cd20989e4309"] as const;
/** Tencent's Hy-MT2 1.8B (Apache 2.0). */
const TRANSLATION = ["tencent/Hy-MT2-1.8B-GGUF", "6c541cd9ceb0f6ae60efb2c29fb597a498203db1"] as const;

function file([repository, revision]: readonly [string, string], name: string, sha256: string, size: number, as = name): ModelFile {
  const { folder, url } = hf(repository, revision, name);
  return { path: `${folder}/${as}`, url, sha256, size };
}

const LLAMA_BUILD = "b13605";
/** llama.cpp's own builds (MIT), processor only: [name, SHA-256, size]. None for the Macs with an Intel processor. */
const LLAMA: Readonly<Record<string, readonly [string, string, number]>> = {
  "darwin-arm64": ["macos-arm64.tar.gz", "30a66e73db2bfbfb44ffc71c63fe50e77c348ffb6105fd503ac898a34a06e294", 17_895_365],
  "linux-x64": ["ubuntu-x64.tar.gz", "fcba06e5b6f68378e4f13ad465e011115e21d427bf233b47139cd52ef6984657", 24_795_972],
  "linux-arm64": ["ubuntu-arm64.tar.gz", "d4417393e0bac2781f15fa774c7492c9d4a980618d6252b92c7b437118b574da", 20_221_305],
  "win32-x64": ["win-cpu-x64.zip", "68a986c363dc7445fa3d2263f301a5ee547582ab67dc9caa8e7bc0c109410695", 27_749_840],
  "win32-arm64": ["win-cpu-arm64.zip", "8e68b9e9e514efb16113e09966dd6e9b7e48a61839a27307f9181081464cd76e", 15_572_902],
};

export const MODEL_FILES = {
  arabic: { ...file(ARABIC, "model.int8.onnx", "017a46ae61bf437d580b65242fbdf2a63de7649f9646d6f662866c7d470fe2bb", 131_652_238, "sherpa.model.int8.onnx"), finish: "nemo" },
  arabicTokens: file(ARABIC, "vocab.txt", "b5d39b52143723e71d997ed5dd8a68aa5facbd0a7c84a47669f83b0033d33164", 12_924),
  // full precision: the 8-bit one hears 2 to 3 times less French, below the threshold set for this model
  tinyEncoder: file(TINY, "tiny-encoder.onnx", "42c1d4cbf889632ba21ab6f0d4064c80209755f265ce5cd630db4a6793e7089c", 37_647_080),
  tinyDecoder: file(TINY, "tiny-decoder.onnx", "e144c07dc6b55cece24392811f2d934b97013811f5e677d1315d341a0a74a25d", 114_505_801),
  smallEncoder: file(SMALL, "small-encoder.int8.onnx", "4cbe7b22fa9026b843b60a68640c747de05bafb1a11b57edc0e66c232d9f33a9", 112_442_483),
  smallDecoder: file(SMALL, "small-decoder.int8.onnx", "acad50b5c782696e91b55914cc5ab4f756f1532f76e22aa6fc615f39fb69a8ee", 262_226_114),
  smallTokens: file(SMALL, "small-tokens.txt", "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126", 816_730),
  translation: file(TRANSLATION, "Hy-MT2-1.8B-Q4_K_M.gguf", "dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699", 1_133_080_448),
} as const satisfies Record<string, ModelFile>;

export const LLAMA_FOLDER = "llama";

/** The program that runs the translation model, for this computer; null: there is none. */
export function llamaArchive(platform: string, arch: string): ModelFile | null {
  const build = LLAMA[`${platform}-${arch}`];
  if (!build) return null;
  const [name, sha256, size] = build;
  const url = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}/llama-${LLAMA_BUILD}-bin-${name}`;
  return { path: `${LLAMA_FOLDER}/${LLAMA_BUILD}`, url, sha256, size, finish: "archive" };
}

/** What sherpa-onnx wants to read in a NeMo model and that this export does not say. The weights are untouched. */
const NEMO_DESCRIPTION: Readonly<Record<string, string>> = {
  vocab_size: "1024",
  normalize_type: "per_feature",
  subsampling_factor: "8",
  model_type: "EncDecHybridRNNTCTCBPEModel",
  version: "1",
  model_author: "NeMo",
};

/** One length-delimited protobuf field. */
function field(number: number, data: Uint8Array): Uint8Array {
  const head = [(number << 3) | 2];
  let size = data.length;
  for (; size > 0x7f; size >>= 7) head.push((size & 0x7f) | 0x80);
  return Uint8Array.from([...head, size, ...data]);
}

/**
 * What to append to the file. An ONNX file is a protobuf message, and a repeated field may be appended at its end:
 * `metadata_props` is field 14 of ModelProto, each entry holding a key (1) and a value (2).
 */
export function nemoDescription(): Uint8Array {
  const text = new TextEncoder();
  const entries = Object.entries(NEMO_DESCRIPTION).map(([k, v]) => field(14, Uint8Array.from([...field(1, text.encode(k)), ...field(2, text.encode(v))])));
  return Uint8Array.from(entries.flatMap((e) => [...e]));
}
