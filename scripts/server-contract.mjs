// The values this app reproduces from the server (`contract/studio.json`), copied from the sada repository.
//   npm run contract:update   replaces the copy with the file of sada's main branch
//   npm run contract:check    fails when the copy differs from it (CI)
import { readFile, writeFile } from "node:fs/promises";

const SOURCE = "https://raw.githubusercontent.com/thesadaproject/sada/main/contract/studio.json";
const COPY = new URL("../contract/studio.json", import.meta.url);

const res = await fetch(SOURCE, { signal: AbortSignal.timeout(20_000) });
if (!res.ok) {
  console.error(`${SOURCE}: HTTP ${res.status}`);
  process.exit(1);
}
const latest = await res.text();
if (process.argv.includes("--check")) {
  if (latest !== (await readFile(COPY, "utf8"))) {
    console.error("contract/studio.json differs from the server's: run `npm run contract:update`, then fix what `npm test` reports.");
    process.exit(1);
  }
  console.log("contract/studio.json is the server's.");
} else {
  await writeFile(COPY, latest);
  console.log("contract/studio.json updated: run `npm test`.");
}
