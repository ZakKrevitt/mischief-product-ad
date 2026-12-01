/**
 * One ad, in one folder. Each step is paid at most once for the same inputs:
 *
 *   ads/<id>/
 *     ad.json              product, script, claims, beats, takes, stars, costs
 *     photos/p1.jpg ...    the product's own photos
 *     stills/b1.png        optional lifestyle stills (with .png.json: prompt and cost)
 *     shots/b1.jpg         the 16:9 frame each beat's takes start from (720p preview)
 *     takes/               mischief clips and jobs.json, the paid-job ledger
 *     voice/<hash>.mp3     one file per voiceover line
 *     music/<hash>.mp3     the music clip
 *     card.png             the closing card
 *     ad.mp4               the cut
 *
 * plan: read the product, write the script.   takes: 3 mischief takes per beat.
 * star: pick a take per beat.                  voice, music: the audio.   cut: the MP4.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { DURATIONS, RESOLUTIONS, type ClientOptions, type Duration, type MischiefRequest, type MischiefResult, type Resolution, type VideoJob } from "../mischief.ts";
import { toWideFrame } from "./canvas.ts";
import { clipHash, priceClips, runClips, type BatchTotals, type ClipSpec } from "./clips.ts";
import { closingCard, mediaSeconds, renderCut, type CutInput, type CutPlan } from "./cut.ts";
import { chatJson, music as makeMusic, MUSIC_MODEL, SCRIPT_MODEL, speech as makeSpeech, SPEECH_MODEL, SPEECH_VOICE, type CallOptions, type Paid } from "./openrouter.ts";
import { loadImage, readProduct, type Product } from "./product.ts";
import { motionPrompt, parseScript, SCRIPT_SYSTEM, scriptUserPrompt, voiceWords, type Script } from "./script.ts";
import { makeStill, STILL_MODEL } from "./stills.ts";

export const DEFAULT_TAKES = 3;
export const DEFAULT_DURATION: Duration = 5;
export const DEFAULT_RESOLUTION: Resolution = "720p";
export const MAX_PHOTOS = 4;

export interface Take {
  take: number;
  key: string;
  hash: string;
  status: "queued" | "generating" | "done" | "cached" | "failed" | "skipped";
  file?: string;
  duration: Duration;
  resolution: Resolution;
  costUsd: number;
  costIsEstimate: boolean;
  wallTimeMs: number | null;
  error?: string;
}

export interface AdBeat {
  voice: string;
  shot: string;
  motion: string;
  /** The image the takes start from: one of the product photos, or a lifestyle still. */
  source: string;
  /** The 16:9 preview of that image. */
  frame: string;
  takes: Take[];
  /** The starred take's number. */
  starred?: number;
}

export interface CostLine {
  step: string;
  model: string;
  costUsd: number;
  costIsEstimate: boolean;
  wallTimeMs: number;
  at: string;
  /** A take that failed after its submit may have been billed: an estimate, replaced if the same job is collected later. */
  maybeBilled?: boolean;
}

export interface Ad {
  id: string;
  createdAt: string;
  product: Product;
  photos: string[];
  script: Script & { model: string; hash: string };
  beats: AdBeat[];
  voice?: { model: string; voice: string; lines: { text: string; file: string; seconds: number }[] };
  music?: { model: string; prompt: string; file: string };
  cut?: { file: string; seconds: number; over: number; silent: boolean; createdAt: string };
  costs: CostLine[];
}

export function adSlug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "ad";
}

const sha = (...parts: (string | Uint8Array)[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(typeof p === "string" ? p : Buffer.from(p)).update("\0");
  return h.digest("hex").slice(0, 16);
};

export class AdStore {
  private writing = new Map<string, Promise<void>>();
  constructor(readonly root = "ads") {}

  dir(id: string): string {
    if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new Error(`No ad called "${id}".`);
    return join(this.root, id);
  }

  async load(id: string): Promise<Ad> {
    const file = join(this.dir(id), "ad.json");
    if (!existsSync(file)) throw new Error(`No ad called "${id}". Run plan first.`);
    return JSON.parse(await readFile(file, "utf8")) as Ad;
  }

  /** One write at a time per ad, each a snapshot taken when save() was called. */
  save(ad: Ad): Promise<void> {
    const dir = this.dir(ad.id);
    const snapshot = JSON.stringify(ad, null, 2) + "\n";
    const next = (this.writing.get(ad.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      await writeFile(join(dir, "ad.json.tmp"), snapshot);
      await rename(join(dir, "ad.json.tmp"), join(dir, "ad.json"));
    });
    this.writing.set(ad.id, next);
    return next;
  }

  async list(): Promise<string[]> {
    if (!existsSync(this.root)) return [];
    const { readdir } = await import("node:fs/promises");
    return (await readdir(this.root, { withFileTypes: true })).filter((d) => d.isDirectory() && existsSync(join(this.root, d.name, "ad.json"))).map((d) => d.name);
  }
}

function logCost(ad: Ad, step: string, paid: Paid<unknown>) {
  ad.costs.push({ step, model: paid.model, costUsd: paid.costUsd, costIsEstimate: paid.costIsEstimate, wallTimeMs: paid.wallTimeMs, at: new Date().toISOString() });
}

/** Everything this ad has paid for, from the cost log (takes included). */
export function totalCost(ad: Ad): number {
  return Math.round(ad.costs.reduce((a, c) => a + c.costUsd, 0) * 10_000) / 10_000;
}

export interface PlanOptions extends CallOptions {
  name?: string;
  /** Write a new script even if one exists (a new paid call). */
  rewrite?: boolean;
  model?: string;
  /** Injected in tests. */
  chat?: typeof chatJson;
}

/**
 * Reads the product and writes the script. Running it again with the same product and name
 * reuses the saved script (no call) unless rewrite is set.
 */
export async function planAd(store: AdStore, input: string, opts: PlanOptions = {}): Promise<{ ad: Ad; scriptCached: boolean }> {
  const product = await readProduct(input, { fetch: opts.fetch });
  if (product.images.length === 0) throw new Error("The product has no images. This kit needs at least one real product photo.");
  const id = adSlug(opts.name ?? product.title);
  const dir = store.dir(id);
  const existing = existsSync(join(dir, "ad.json")) ? await store.load(id) : null;
  for (const sub of ["photos", "stills", "shots", "takes", "voice", "music"]) await mkdir(join(dir, sub), { recursive: true });

  const photos: string[] = [];
  for (const [i, src] of product.images.slice(0, MAX_PHOTOS).entries()) {
    const file = `photos/p${i + 1}.jpg`;
    if (!existsSync(join(dir, file))) {
      const { data } = await sharp(await loadImage(src, { fetch: opts.fetch })).rotate().flatten({ background: "#ffffff" }).jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true });
      await writeFile(join(dir, file), data);
    }
    photos.push(file);
  }

  const model = opts.model ?? SCRIPT_MODEL;
  const user = scriptUserPrompt(product);
  const hash = sha(model, SCRIPT_SYSTEM, user);
  let script: Ad["script"];
  let scriptCached = false;
  const ad: Ad = existing ?? { id, createdAt: new Date().toISOString(), product, photos, script: undefined as never, beats: [], costs: [] };
  ad.product = product;
  ad.photos = photos;
  if (existing && existing.script.hash === hash && !opts.rewrite) {
    script = { ...parseScriptAgain(existing.script, product), model: existing.script.model, hash };
    scriptCached = true;
  } else {
    const paid = await (opts.chat ?? chatJson)(SCRIPT_SYSTEM, user, { ...opts, model });
    logCost(ad, "script", paid);
    // Save the cost before parsing, so a paid answer that fails the checks is still on record.
    await store.save(ad).catch(() => {});
    script = { ...parseScript(paid.value, product), model, hash };
  }
  ad.script = script;

  const beats: AdBeat[] = [];
  for (const [i, b] of script.beats.entries()) {
    const old = existing?.beats[i];
    const keep = scriptCached && old;
    const source = keep ? old.source : photos[i % photos.length]!;
    const frame = `shots/b${i + 1}.jpg`;
    if (!keep || !existsSync(join(dir, frame))) {
      await writeFile(join(dir, frame), (await toWideFrame(new Uint8Array(await readFile(join(dir, source))), { resolution: "720p", fill: "auto" })).jpeg);
    }
    beats.push({ ...b, source, frame, takes: keep ? old.takes : [], starred: keep ? old.starred : undefined });
  }
  ad.beats = beats;
  await store.save(ad);
  return { ad, scriptCached };
}

/** Re-checks a saved script's claims against the page as it reads now. */
function parseScriptAgain(saved: Script, product: Product): Script {
  const script = parseScript({ beats: saved.beats, closing: saved.closing, claims: saved.claims.map(({ text, quote }) => ({ text, quote })) }, product);
  script.claims.forEach((c, i) => saved.claims[i]?.accepted && (c.accepted = true));
  return script;
}

/** Records that a person checked an unsupported claim against the page and keeps it. */
export function acceptClaim(ad: Ad, claimNumber: number): void {
  const c = ad.script.claims[claimNumber - 1];
  if (!c) throw new Error(`No claim ${claimNumber}. This script has ${ad.script.claims.length}.`);
  c.accepted = true;
}

export const LIFESTYLE_STYLE =
  "Fine-art studio photograph, one impossible sculptural setting around the product, soft gallery light, calm negative space, 16:9.";

export function lifestylePrompt(beat: Pick<AdBeat, "shot">, productTitle: string): string {
  return `${beat.shot} ${LIFESTYLE_STYLE} The product is the one in the input image, ${productTitle}: keep it exactly as it is, same shape, colour, label and proportions. No people, no text, no logos other than the product's own.`;
}

/**
 * Optional: a generated lifestyle still per beat, with the real product photo sent as an input
 * image. Image models still redraw products, so compare each still with the photo before taking
 * it further. A still that exists is reused.
 */
export async function makeLifestyle(store: AdStore, ad: Ad, opts: { beats?: number[]; make?: typeof makeStill } & CallOptions = {}): Promise<void> {
  const dir = store.dir(ad.id);
  const wanted = opts.beats ?? ad.beats.map((_, i) => i + 1);
  for (const n of wanted) {
    const beat = ad.beats[n - 1];
    if (!beat) throw new Error(`No beat ${n}.`);
    const photo = new Uint8Array(await readFile(join(dir, ad.photos[(n - 1) % ad.photos.length]!)));
    const prompt = lifestylePrompt(beat, ad.product.title);
    const file = `stills/b${n}-${sha(STILL_MODEL, prompt, photo).slice(0, 8)}.png`;
    const r = await (opts.make ?? makeStill)(prompt, join(dir, file), { images: [photo], aspectRatio: "16:9", apiKey: opts.apiKey, baseUrl: opts.baseUrl, fetch: opts.fetch });
    if (!r.cached) logCost(ad, `still b${n}`, { value: null, model: STILL_MODEL, costUsd: r.costUsd, costIsEstimate: r.costIsEstimate, wallTimeMs: r.wallTimeMs });
    beat.source = file;
    beat.starred = undefined;
    await writeFile(join(dir, beat.frame), (await toWideFrame(new Uint8Array(await readFile(join(dir, file))), { resolution: "720p", fill: "auto" })).jpeg);
    await store.save(ad);
  }
}

/** Goes back to the product photo for a beat. */
export async function usePhoto(store: AdStore, ad: Ad, beatNumber: number, photoNumber = 1): Promise<void> {
  const beat = ad.beats[beatNumber - 1];
  const photo = ad.photos[photoNumber - 1];
  if (!beat || !photo) throw new Error("No such beat or photo.");
  beat.source = photo;
  beat.starred = undefined;
  const dir = store.dir(ad.id);
  await writeFile(join(dir, beat.frame), (await toWideFrame(new Uint8Array(await readFile(join(dir, photo))), { resolution: "720p", fill: "auto" })).jpeg);
  await store.save(ad);
}

export interface TakeOptions {
  takes?: number;
  duration?: Duration;
  resolution?: Resolution;
  /** Beat numbers, from 1. Default: all. */
  beats?: number[];
  retryFailed?: boolean;
  signal?: AbortSignal;
  clientOptions?: ClientOptions;
  onUpdate?: (ad: Ad) => void;
  generate?: (req: MischiefRequest, opts: ClientOptions) => Promise<MischiefResult>;
  resume?: (job: VideoJob | string, opts?: ClientOptions) => Promise<Pick<MischiefResult, "job" | "video" | "costUsd" | "wallTimeMs">>;
}

async function takeSpecs(store: AdStore, ad: Ad, opts: TakeOptions) {
  const takes = opts.takes ?? DEFAULT_TAKES;
  const duration = opts.duration ?? DEFAULT_DURATION;
  const resolution = opts.resolution ?? DEFAULT_RESOLUTION;
  if (!(takes >= 1 && takes <= 6)) throw new Error("Takes per beat must be 1 to 6.");
  if (!DURATIONS.includes(duration)) throw new Error(`Length must be ${DURATIONS.join(" or ")} seconds.`);
  if (!RESOLUTIONS.includes(resolution)) throw new Error(`Quality must be ${RESOLUTIONS.join(" or ")}.`);
  const dir = store.dir(ad.id);
  const wanted = opts.beats ?? ad.beats.map((_, i) => i + 1);
  const specs: (ClipSpec & { beat: number })[] = [];
  for (const n of wanted) {
    const beat = ad.beats[n - 1];
    if (!beat) throw new Error(`No beat ${n}.`);
    const image = (await toWideFrame(new Uint8Array(await readFile(join(dir, beat.source))), { resolution, fill: "auto" })).jpeg;
    for (let t = 1; t <= takes; t++) {
      const base = { image, prompt: motionPrompt(beat), duration, resolution, take: t };
      specs.push({ ...base, key: `b${n}-t${t}-${clipHash(base).slice(0, 8)}`, beat: n });
    }
  }
  return { specs, dir: join(dir, "takes"), duration, resolution };
}

export async function priceTakes(store: AdStore, ad: Ad, opts: TakeOptions = {}) {
  const { specs, dir } = await takeSpecs(store, ad, opts);
  return priceClips(specs, dir);
}

/** Makes the takes. A beat's takes are replaced by the ones for its current shot and settings. */
export async function makeTakes(store: AdStore, ad: Ad, opts: TakeOptions = {}): Promise<BatchTotals> {
  const { specs, dir, duration, resolution } = await takeSpecs(store, ad, opts);
  const byKey = new Map(specs.map((s) => [s.key, s]));
  for (const n of new Set(specs.map((s) => s.beat))) {
    const beat = ad.beats[n - 1]!;
    const keys = new Set(specs.filter((s) => s.beat === n).map((s) => s.key));
    if (!beat.takes.every((t) => keys.has(t.key))) beat.starred = undefined;
    beat.takes = specs
      .filter((s) => s.beat === n)
      .map((s) => beat.takes.find((t) => t.key === s.key) ?? { take: s.take!, key: s.key, hash: clipHash(s), status: "queued", duration, resolution, costUsd: 0, costIsEstimate: false, wallTimeMs: null });
  }
  await store.save(ad);
  const { totals } = await runClips(
    specs.map(({ beat: _b, ...s }) => s),
    {
      dir,
      retryFailed: opts.retryFailed,
      signal: opts.signal,
      clientOptions: opts.clientOptions,
      generate: opts.generate,
      resume: opts.resume,
      onUpdate: (rec) => {
        const s = byKey.get(rec.key)!;
        const take = ad.beats[s.beat - 1]!.takes.find((t) => t.key === rec.key)!;
        take.status = rec.status;
        if (rec.video) take.file = `takes/${rec.video}`;
        const step = `take ${rec.key}`;
        // Collecting a job that failed earlier replaces its "may be billed" line, so it is counted once.
        if (rec.status === "done" && rec.resumed) ad.costs = ad.costs.filter((c) => !(c.step === step && c.maybeBilled));
        if (rec.status === "failed" && rec.costUsd > 0 && !ad.costs.some((c) => c.step === step && c.maybeBilled)) {
          // Billed or maybe billed, with no video (for example the download failed): keep it in the ad's total.
          ad.costs.push({ step, model: "tbc/mischief-1", costUsd: rec.costUsd, costIsEstimate: true, wallTimeMs: rec.wallTimeMs ?? 0, at: new Date().toISOString(), maybeBilled: true });
        }
        if (rec.status === "done") {
          logCost(ad, step, { value: null, model: "tbc/mischief-1", costUsd: rec.costUsd, costIsEstimate: rec.costIsEstimate, wallTimeMs: rec.wallTimeMs ?? 0 });
          take.costUsd = rec.costUsd;
          take.costIsEstimate = rec.costIsEstimate;
          take.wallTimeMs = rec.wallTimeMs;
        } else if (rec.status === "cached" && rec.firstCostUsd !== undefined && !take.costUsd) take.costUsd = rec.firstCostUsd;
        if (rec.error) take.error = rec.error;
        void store.save(ad);
        opts.onUpdate?.(structuredClone(ad));
      },
    },
  );
  await store.save(ad);
  return totals;
}

export function star(ad: Ad, beatNumber: number, take: number): void {
  const beat = ad.beats[beatNumber - 1];
  if (!beat) throw new Error(`No beat ${beatNumber}. This ad has ${ad.beats.length}.`);
  const t = beat.takes.find((x) => x.take === take);
  if (!t || !t.file || !(t.status === "done" || t.status === "cached")) throw new Error(`Beat ${beatNumber} has no finished take ${take}.`);
  beat.starred = take;
}

/** Voiceover: one file per line (each beat, then the closing). A line already spoken is reused. */
export async function makeVoice(store: AdStore, ad: Ad, opts: CallOptions & { model?: string; voice?: string; speak?: typeof makeSpeech } = {}): Promise<number> {
  const model = opts.model ?? SPEECH_MODEL;
  const voice = opts.voice ?? SPEECH_VOICE;
  const dir = store.dir(ad.id);
  const lines: NonNullable<Ad["voice"]>["lines"] = [];
  let paid = 0;
  for (const text of [...ad.beats.map((b) => b.voice), ad.script.closing]) {
    const h = sha(model, voice, text);
    const found = (["mp3", "wav", "ogg", "m4a", "flac"] as const).map((e) => `voice/${h}.${e}`).find((f) => existsSync(join(dir, f)));
    let file = found;
    if (!file) {
      const r = await (opts.speak ?? makeSpeech)(text, { ...opts, model, voice });
      file = `voice/${h}.${r.value.ext}`;
      await writeFile(join(dir, file), r.value.audio);
      logCost(ad, "voice", r);
      paid++;
      await store.save(ad);
    }
    lines.push({ text, file, seconds: await mediaSeconds(join(dir, file)) });
  }
  ad.voice = { model, voice, lines };
  await store.save(ad);
  return paid;
}

export function musicPrompt(ad: Ad): string {
  return `Instrumental only, no vocals. A calm, warm, minimal piece for a 15 second product video about ${ad.product.title}: soft synth pads, gentle plucked melody, light percussion, steady tempo, clean ending.`;
}

export async function makeMusicTrack(store: AdStore, ad: Ad, opts: CallOptions & { prompt?: string; model?: string; compose?: typeof makeMusic } = {}): Promise<boolean> {
  const model = opts.model ?? MUSIC_MODEL;
  const prompt = opts.prompt ?? musicPrompt(ad);
  const dir = store.dir(ad.id);
  const h = sha(model, prompt);
  const found = (["mp3", "wav", "ogg", "m4a", "flac"] as const).map((e) => `music/${h}.${e}`).find((f) => existsSync(join(dir, f)));
  if (found) {
    ad.music = { model, prompt, file: found };
    await store.save(ad);
    return false;
  }
  const r = await (opts.compose ?? makeMusic)(prompt, { ...opts, model });
  const file = `music/${h}.${r.value.ext}`;
  await writeFile(join(dir, file), r.value.audio);
  logCost(ad, "music", r);
  ad.music = { model, prompt, file };
  await store.save(ad);
  return true;
}

/** Cuts ad.mp4 from the starred takes. Free (ffmpeg). */
export async function cutAd(store: AdStore, ad: Ad, opts: { silent?: boolean; render?: typeof renderCut } = {}): Promise<CutPlan> {
  const dir = store.dir(ad.id);
  const unstarred = ad.beats.map((b, i) => (b.starred ? 0 : i + 1)).filter(Boolean);
  if (unstarred.length) throw new Error(`Star a take for beat ${unstarred.join(", ")} first (npm run ad -- star ${ad.id} <beat> <take>, or the review page).`);
  const unsupported = ad.script.claims.filter((c) => !c.supported && !c.accepted);
  if (unsupported.length) {
    throw new Error(`The voiceover makes claims the page does not support: ${unsupported.map((c) => `"${c.text}"`).join("; ")}. Run plan --rewrite, or accept them after checking the page (npm run ad -- accept ${ad.id} <claim>).`);
  }
  const silent = opts.silent ?? !ad.voice;
  if (!silent && !ad.voice) throw new Error("Make the voiceover first (npm run ad -- voice), or cut a silent draft with --silent.");
  if (!silent && ad.voice!.lines.length !== ad.beats.length + 1) throw new Error("The voiceover is out of date with the script. Run voice again.");
  await writeFile(join(dir, "card.png"), await closingCard(new Uint8Array(await readFile(join(dir, ad.photos[0]!))), ad.product.title, ad.product.price));
  const input: CutInput = {
    beats: await Promise.all(
      ad.beats.map(async (b, i) => {
        const take = b.takes.find((t) => t.take === b.starred)!;
        const clip = join(dir, take.file!);
        const line = silent ? undefined : ad.voice!.lines[i]!;
        return { clip, clipSeconds: await mediaSeconds(clip), voice: line ? { file: join(dir, line.file), seconds: line.seconds } : undefined };
      }),
    ),
    card: { image: join(dir, "card.png"), voice: silent ? undefined : (() => { const l = ad.voice!.lines.at(-1)!; return { file: join(dir, l.file), seconds: l.seconds }; })() },
    music: !silent && ad.music ? join(dir, ad.music.file) : undefined,
  };
  const plan = await (opts.render ?? renderCut)(input, join(dir, "ad.mp4"));
  ad.cut = { file: "ad.mp4", seconds: plan.seconds, over: plan.over, silent, createdAt: new Date().toISOString() };
  await store.save(ad);
  return plan;
}

export { voiceWords };
