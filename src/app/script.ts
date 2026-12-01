/**
 * The 15 second script: 3 or 4 beats, each a voiceover line, a shot and a camera motion, then a
 * closing line. A chat model writes it from the product page.
 *
 * Claims: the model must list every factual claim the voiceover makes, each with the exact
 * words from the page that support it. checkClaims() then looks for those words in the page
 * text. A claim whose quote is not on the page is marked unsupported, and the ad will not cut
 * until it is removed or the user accepts it (--accept-claims). The model's own check is not
 * trusted; this one is.
 */

import type { Product } from "./product.ts";

export interface Beat {
  /** What the voice says over this shot. Short: about 2.5 words a second. */
  voice: string;
  /** What the shot shows, for the optional lifestyle still. */
  shot: string;
  /** The camera motion for mischief. Camera and light only; the product never changes. */
  motion: string;
}

export interface Claim {
  text: string;
  /** Words copied from the page that support it. */
  quote: string;
  /** The quote was found in the page text. */
  supported: boolean;
  /** A person checked it and kept it although the quote was not found. */
  accepted?: boolean;
}

export interface Script {
  beats: Beat[];
  closing: string;
  claims: Claim[];
}

export const KEEP_THE_PRODUCT = "the product keeps its exact shape, colour, label and proportions; nothing is added or removed";

export const SCRIPT_SYSTEM = `You write 15 second video ads for one product, from its product page only.
Answer with one JSON object and nothing else:
{"beats":[{"voice":"...","shot":"...","motion":"..."}],"closing":"...","claims":[{"text":"...","quote":"..."}]}
Rules:
- 3 or 4 beats. Each "voice" line is at most 9 words. "closing" is at most 8 words and names the product.
- The whole voiceover is at most 36 words, so it fits 15 seconds read calmly.
- "shot": one sentence describing a still of the product in a setting that fits the page. The product itself is unchanged.
- "motion": one short camera move for a 5 second clip, such as "slow push in", "slow orbit to the left", "light sweeps across the surface". Camera and light only.
- Use only facts that appear on the page. No prices, discounts, awards, health or environmental claims, comparisons or superlatives unless the page states them.
- "claims": every factual statement the voiceover makes about the product (material, size, use, origin, care, features). For each, "quote" is the exact words from the page that support it, copied character for character. Opinions and moods ("quiet evenings") are not claims.`;

export function scriptUserPrompt(product: Product): string {
  return `Product page text:\n"""\n${product.pageText.slice(0, 6000)}\n"""\nPrice: ${product.price ?? "not stated"} (do not say the price; the closing card shows it).`;
}

/** Checks the model's answer and turns it into a Script, with claims checked against the page. */
export function parseScript(value: unknown, product: Product): Script {
  const v = value as any;
  const beats: Beat[] = (Array.isArray(v?.beats) ? v.beats : [])
    .map((b: any) => ({ voice: str(b?.voice), shot: str(b?.shot), motion: str(b?.motion) }))
    .filter((b: Beat) => b.voice && b.motion);
  if (beats.length < 2 || beats.length > 5) throw new Error(`The script needs 2 to 5 beats (3 or 4 asked for), each with a voice line and a motion; it had ${beats.length}. Run plan again with --rewrite.`);
  const closing = str(v?.closing);
  if (!closing) throw new Error("The script has no closing line. Run plan again with --rewrite.");
  const claims = (Array.isArray(v?.claims) ? v.claims : []).map((c: any) => ({ text: str(c?.text), quote: str(c?.quote) })).filter((c: { text: string }) => c.text);
  return { beats, closing, claims: checkClaims(claims, product.pageText) };
}

/** A claim is supported when its quote, ignoring case, spacing and punctuation, is in the page text. */
export function checkClaims(claims: { text: string; quote: string }[], pageText: string): Claim[] {
  const page = normalize(pageText);
  return claims.map((c) => {
    const q = normalize(c.quote);
    return { ...c, supported: q.length >= 3 && page.includes(q) };
  });
}

export function voiceWords(s: Script): number {
  return [...s.beats.map((b) => b.voice), s.closing].join(" ").split(/\s+/).filter(Boolean).length;
}

/** The mischief prompt for a beat: its camera motion, then the instruction to keep the product. */
export function motionPrompt(beat: Beat): string {
  return `${beat.motion.replace(/[.;\s]+$/, "")}, smooth and steady; ${KEEP_THE_PRODUCT}.`;
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9%'.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function str(v: unknown): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
}
