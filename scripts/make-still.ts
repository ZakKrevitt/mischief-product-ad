/**
 * Makes the sample product photo with an image model, for trying the kit without a store.
 *
 *   npm run make-still                       writes samples/tidepool-lamp/lamp.png and .png.json (about $0.14)
 *   npm run make-still -- --prompt "..." --out samples/mine.png
 *
 * An existing file is reused and nothing is sent, so running it again never pays twice.
 */

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { makeStill, STILL_MODEL } from "../src/app/stills.ts";
import { SAMPLE_ASPECT, SAMPLE_PROMPT, SAMPLE_STILL } from "../samples/sample.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
const { values } = parseArgs({ options: { prompt: { type: "string" }, out: { type: "string" } } });
const prompt = values.prompt ?? SAMPLE_PROMPT;
const out = values.out ?? SAMPLE_STILL;

console.log(`${STILL_MODEL}, ${SAMPLE_ASPECT}: ${prompt}`);
const r = await makeStill(prompt, out, { aspectRatio: SAMPLE_ASPECT });
console.log(
  r.cached
    ? `${out} already exists: reused it, nothing was sent.`
    : `saved ${out}: ${r.costIsEstimate ? "~" : ""}$${r.costUsd.toFixed(4)}, ${(r.wallTimeMs / 1000).toFixed(1)} s`,
);
