/** Which computers can write and translate the captions themselves; on the others the server does it. */
import { recitationSupported } from "../recitation/support";

/** Models in memory take 2.5 GB beside the live, and the live its own: a computer sold with 8 GB announces a little less. */
const MIN_MEMORY = 7 * 1024 ** 3;
const MIN_CORES = 4;

export function captionsSupported(c: { platform: string; arch: string; cores: number; memory: number }): boolean {
  return recitationSupported(c.platform, c.arch) && c.cores >= MIN_CORES && c.memory >= MIN_MEMORY;
}

/** Never every core: the encoder of the live runs beside. */
export const captionThreads = (cores: number): number => Math.max(1, Math.min(4, cores - 2));
