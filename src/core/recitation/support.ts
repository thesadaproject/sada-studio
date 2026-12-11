/** Where `onnxruntime-node` ships a native binary (no `darwin/x64`: Intel Macs cannot run the model). */
const SUPPORTED: Readonly<Record<string, readonly string[]>> = {
  darwin: ["arm64"],
  linux: ["x64", "arm64"],
  win32: ["x64", "arm64"],
};

export function recitationSupported(platform: string, arch: string): boolean {
  return SUPPORTED[platform]?.includes(arch) ?? false;
}
