/**
 * The cut: the starred take of each beat, timed to its voiceover line, then a closing card with
 * the product photo, name and price as real text (drawn here, never generated), the voice on
 * top and the music ducked under it. 1280x720, 24 fps, H.264 and AAC. Needs ffmpeg and ffprobe.
 *
 * Timing: a beat lasts as long as its line plus a breath (at least 2 s). A beat longer than its
 * clip holds the clip's last frame. The closing card gets its own line plus a breath, at least
 * 2.5 s, and is stretched so the ad reaches 15 s. If the lines are too long for 15 s the ad runs
 * longer and the plan says so, rather than speeding the voice up.
 * Without voiceover (a silent draft), each beat uses its whole clip, up to 3.5 s.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import sharp from "sharp";

const run = promisify(execFile);

export const TARGET_SECONDS = 15;
export const BREATH = 0.4;
export const VOICE_LEAD = 0.2;
export const MIN_BEAT = 2;
export const MIN_CARD = 2.5;
export const SILENT_BEAT_MAX = 3.5;
export const FPS = 24;

export interface CutInput {
  beats: { clip: string; clipSeconds: number; voice?: { file: string; seconds: number } }[];
  card: { image: string; voice?: { file: string; seconds: number } };
  music?: string;
  target?: number;
}

export interface CutPlan {
  /** Start and length of each beat, then the card last. */
  segments: { start: number; seconds: number; hold: number }[];
  seconds: number;
  /** When the ad runs past the target: by how much, and why. */
  over: number;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function planCut(input: CutInput): CutPlan {
  if (input.beats.length === 0) throw new Error("Star a take for at least one beat first.");
  const target = input.target ?? TARGET_SECONDS;
  const voiced = input.beats.some((b) => b.voice) || Boolean(input.card.voice);
  const lengths = input.beats.map((b) =>
    voiced ? Math.max(MIN_BEAT, (b.voice?.seconds ?? 0) + VOICE_LEAD + BREATH) : Math.min(b.clipSeconds, SILENT_BEAT_MAX),
  );
  const used = lengths.reduce((a, b) => a + b, 0);
  let card = Math.max(MIN_CARD, (input.card.voice?.seconds ?? 0) + VOICE_LEAD + BREATH + 0.2);
  if (used + card < target) card = target - used;
  const segments: CutPlan["segments"] = [];
  let t = 0;
  input.beats.forEach((b, i) => {
    segments.push({ start: r3(t), seconds: r3(lengths[i]!), hold: r3(Math.max(0, lengths[i]! - b.clipSeconds)) });
    t += lengths[i]!;
  });
  segments.push({ start: r3(t), seconds: r3(card), hold: 0 });
  const seconds = r3(t + card);
  return { segments, seconds, over: r3(Math.max(0, seconds - target)) };
}

/** The ffmpeg arguments for a plan. Pure, so tests can read them. */
export function cutArgs(input: CutInput, plan: CutPlan, out: string): string[] {
  const args = ["-y", "-loglevel", "error"];
  const filters: string[] = [];
  const n = input.beats.length;
  input.beats.forEach((b) => args.push("-i", b.clip));
  const card = plan.segments[n]!;
  args.push("-loop", "1", "-framerate", String(FPS), "-t", String(card.seconds), "-i", input.card.image);

  const frame = `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,fps=${FPS},setsar=1`;
  input.beats.forEach((b, i) => {
    const s = plan.segments[i]!;
    const take = r3(Math.min(s.seconds, b.clipSeconds));
    const hold = s.hold > 0 ? `,tpad=stop_mode=clone:stop_duration=${s.hold}` : "";
    filters.push(`[${i}:v]trim=0:${take},setpts=PTS-STARTPTS,${frame}${hold}[v${i}]`);
  });
  filters.push(`[${n}:v]${frame},trim=0:${card.seconds},setpts=PTS-STARTPTS[v${n}]`);
  filters.push(`${Array.from({ length: n + 1 }, (_, i) => `[v${i}]`).join("")}concat=n=${n + 1}:v=1:a=0[v]`);

  // Voice lines, each delayed to its segment.
  const voices: { file: string; at: number }[] = [];
  input.beats.forEach((b, i) => b.voice && voices.push({ file: b.voice.file, at: plan.segments[i]!.start + VOICE_LEAD }));
  if (input.card.voice) voices.push({ file: input.card.voice.file, at: card.start + VOICE_LEAD });
  let nextInput = n + 1;
  const voiceLabels: string[] = [];
  for (const v of voices) {
    args.push("-i", v.file);
    const ms = Math.round(v.at * 1000);
    filters.push(`[${nextInput}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}|${ms}[a${nextInput}]`);
    voiceLabels.push(`[a${nextInput}]`);
    nextInput++;
  }
  const total = plan.seconds;
  let audio: string | null = null;
  if (voiceLabels.length) {
    filters.push(`${voiceLabels.join("")}amix=inputs=${voiceLabels.length}:normalize=0,apad,atrim=0:${total}[voice]`);
    audio = "[voice]";
  }
  if (input.music) {
    args.push("-i", input.music);
    const fade = Math.max(0, total - 1);
    filters.push(`[${nextInput}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${total},asetpts=PTS-STARTPTS,afade=t=in:d=0.3,afade=t=out:st=${fade}:d=1,volume=0.5[mus]`);
    if (audio) {
      // Duck the music under the voice: the voice drives a compressor on the music.
      filters.push(`[voice]asplit=2[vkey][vmix]`);
      filters.push(`[mus][vkey]sidechaincompress=threshold=0.02:ratio=10:attack=15:release=350[duck]`);
      filters.push(`[duck][vmix]amix=inputs=2:normalize=0[a]`);
    } else filters.push(`[mus]anull[a]`);
    audio = "[a]";
  }
  args.push("-filter_complex", filters.join(";"), "-map", "[v]");
  if (audio) args.push("-map", audio, "-c:a", "aac", "-b:a", "160k");
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", String(FPS), "-preset", "medium", "-crf", "20", "-t", String(total), "-movflags", "+faststart", out);
  return args;
}

export async function renderCut(input: CutInput, out: string): Promise<CutPlan> {
  const plan = planCut(input);
  await run("ffmpeg", cutArgs(input, plan, out), { maxBuffer: 16 * 1024 * 1024 });
  return plan;
}

export async function mediaSeconds(file: string): Promise<number> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  const s = Number(stdout.trim());
  if (!Number.isFinite(s) || s <= 0) throw new Error(`Could not read the length of ${file}.`);
  return s;
}

export async function hasFfmpeg(): Promise<boolean> {
  try {
    await run("ffmpeg", ["-version"]);
    await run("ffprobe", ["-version"]);
    return true;
  } catch {
    return false;
  }
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Splits a name into lines of at most `max` characters, at most 3 lines. */
export function wrapName(name: string, max = 20): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of name.split(/\s+/).filter(Boolean)) {
    if (line && (line + " " + word).length > max) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  if (lines.length > 3) return [...lines.slice(0, 2), `${lines.slice(2).join(" ").slice(0, max - 1)}…`];
  return lines;
}

/**
 * The closing card, 1280x720: the product photo whole on the left, the name and the price on
 * the right as real text, on a ground taken from the photo's own dominant colour.
 */
export async function closingCard(photo: Uint8Array, name: string, price: string | null): Promise<Uint8Array> {
  const { dominant } = await sharp(photo).stats();
  const ground = `rgb(${dominant.r},${dominant.g},${dominant.b})`;
  const light = 0.2126 * dominant.r + 0.7152 * dominant.g + 0.0722 * dominant.b > 140;
  const ink = light ? "#16181c" : "#f6f4ef";
  const shot = await sharp(photo).rotate().resize(600, 600, { fit: "inside" }).png().toBuffer({ resolveWithObject: true });
  const lines = wrapName(name);
  const size = lines.length > 2 ? 52 : 64;
  const top = 360 - ((lines.length * size * 1.12 + (price ? 90 : 0)) / 2) + size;
  const text = lines.map((l, i) => `<text x="740" y="${Math.round(top + i * size * 1.12)}" font-size="${size}" font-weight="700">${esc(l)}</text>`).join("");
  const priceText = price ? `<text x="740" y="${Math.round(top + lines.length * size * 1.12 + 40)}" font-size="48" font-weight="500">${esc(price)}</text>` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><g font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-style="normal" fill="${ink}">${text}${priceText}</g></svg>`;
  const png = await sharp({ create: { width: 1280, height: 720, channels: 3, background: ground } })
    .composite([
      { input: shot.data, left: Math.round(60 + (600 - shot.info.width) / 2), top: Math.round(60 + (600 - shot.info.height) / 2) },
      { input: Buffer.from(svg), left: 0, top: 0 },
    ])
    .png()
    .toBuffer();
  return new Uint8Array(png);
}
