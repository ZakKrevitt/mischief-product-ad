/**
 * The non-video OpenRouter calls: the script (a chat model), the voiceover (a speech model) and
 * the music (Lyria). Each one is a paid call that is never retried automatically, and each
 * returns what it cost (OpenRouter's usage.cost, or an estimate marked as one) and its wall time.
 *
 * Tested by the kit authors on 2026-12-01: chat with JSON output; google/lyria-3-clip-preview
 * streamed through chat completions. Listed but NOT tested: POST /api/v1/audio/speech (OpenAI
 * compatible) with elevenlabs/eleven-v4-turbo. Its request shape is from the docs.
 */

import { OPENROUTER_BASE_URL } from "../mischief.ts";

export interface CallOptions {
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

export interface Paid<T> {
  value: T;
  model: string;
  costUsd: number;
  costIsEstimate: boolean;
  wallTimeMs: number;
}

export const SCRIPT_MODEL = "anthropic/claude-haiku-5.5";
export const SPEECH_MODEL = "elevenlabs/eleven-v4-turbo";
export const SPEECH_VOICE = "george";
export const MUSIC_MODEL = "google/lyria-3-clip-preview";

/** Estimates used only when OpenRouter reports no cost. Check the current prices. */
export const ESTIMATE_USD = { script: 0.002, speechPerLine: 0.01, music: 0.04 };

function key(opts: CallOptions): string {
  const k = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!k) throw new Error("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.");
  return k;
}

async function post(path: string, body: unknown, opts: CallOptions): Promise<Response> {
  return (opts.fetch ?? fetch)(`${opts.baseUrl ?? OPENROUTER_BASE_URL}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key(opts)}`, "Content-Type": "application/json", "X-Title": "mischief-kits" },
    body: JSON.stringify(body),
  });
}

async function failure(res: Response, what: string): Promise<Error> {
  const text = await res.text().catch(() => "");
  let message = text.slice(0, 300);
  try {
    message = JSON.parse(text)?.error?.message ?? message;
  } catch {}
  const maybe = res.status >= 500 ? " It may still bill: check https://openrouter.ai/activity before running it again." : "";
  return new Error(`OpenRouter ${res.status} on the ${what}: ${message}${maybe}`);
}

const costOf = (usage: any): number | null => (typeof usage?.cost === "number" ? usage.cost : null);

/** A chat call that must answer with one JSON object. */
export async function chatJson(system: string, user: string, opts: CallOptions & { model?: string } = {}): Promise<Paid<unknown>> {
  const model = opts.model ?? SCRIPT_MODEL;
  const started = Date.now();
  const res = await post(
    "/api/v1/chat/completions",
    {
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.7,
      usage: { include: true },
    },
    opts,
  );
  if (!res.ok) throw await failure(res, "script");
  const body: any = await res.json();
  const text: string = body.choices?.[0]?.message?.content ?? "";
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  let value: unknown;
  try {
    value = JSON.parse(json ?? "");
  } catch {
    throw new Error(`The script model did not answer with JSON. It may have billed: check https://openrouter.ai/activity. It said: ${text.slice(0, 200)}`);
  }
  const cost = costOf(body.usage);
  return { value, model, costUsd: cost ?? ESTIMATE_USD.script, costIsEstimate: cost === null, wallTimeMs: Date.now() - started };
}

/** One voiceover line. Returns the audio bytes (mp3 unless the model sends something else). */
export async function speech(text: string, opts: CallOptions & { model?: string; voice?: string } = {}): Promise<Paid<{ audio: Uint8Array; ext: string }>> {
  if (!text.trim()) throw new Error("A voiceover line is empty.");
  const model = opts.model ?? SPEECH_MODEL;
  const started = Date.now();
  const res = await post("/api/v1/audio/speech", { model, input: text, voice: opts.voice ?? SPEECH_VOICE, response_format: "mp3" }, opts);
  if (!res.ok) throw await failure(res, "voiceover");
  const audio = new Uint8Array(await res.arrayBuffer());
  const kind = audioKind(audio);
  if (kind === "pcm") throw new Error("The speech model sent audio this kit cannot name (no mp3, wav, ogg or m4a header). It may have billed.");
  const header = Number(res.headers.get("x-openrouter-cost") ?? NaN);
  const cost = Number.isFinite(header) ? header : null;
  return { value: { audio, ext: kind }, model, costUsd: cost ?? ESTIMATE_USD.speechPerLine, costIsEstimate: cost === null, wallTimeMs: Date.now() - started };
}

/**
 * A 30 s music clip from Lyria. It is a chat model with audio output, streamed as server-sent
 * events with base64 audio in choices[0].delta.audio.data. Asked for pcm16, it came back as MP3
 * when we tested, so the container is named from its bytes, and headerless PCM is wrapped as
 * 48 kHz stereo WAV.
 */
export async function music(prompt: string, opts: CallOptions & { model?: string } = {}): Promise<Paid<{ audio: Uint8Array; ext: string; text: string }>> {
  if (!prompt.trim()) throw new Error("A music prompt is required.");
  const model = opts.model ?? MUSIC_MODEL;
  const started = Date.now();
  const res = await post(
    "/api/v1/chat/completions",
    { model, messages: [{ role: "user", content: prompt }], modalities: ["text", "audio"], audio: { format: "pcm16" }, stream: true, usage: { include: true } },
    opts,
  );
  if (!res.ok) throw await failure(res, "music");
  const { chunks, text, cost } = parseAudioStream(await res.text());
  if (chunks.length === 0) throw new Error(`The music model sent no audio. It may have billed. Text it sent: ${text.slice(0, 200) || "(none)"}`);
  const raw = decodeChunks(chunks);
  const kind = audioKind(raw);
  const audio = kind === "pcm" ? wrapPcm(raw) : raw;
  return {
    value: { audio, ext: kind === "pcm" ? "wav" : kind, text },
    model,
    costUsd: cost ?? ESTIMATE_USD.music,
    costIsEstimate: cost === null,
    wallTimeMs: Date.now() - started,
  };
}

/** Reads an SSE body (or a plain JSON body, if a provider ignores stream). */
export function parseAudioStream(body: string): { chunks: string[]; text: string; cost: number | null } {
  const payloads: any[] = [];
  if (body.trimStart().startsWith("{")) payloads.push(JSON.parse(body));
  else {
    for (const line of body.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue; // comments such as ": OPENROUTER PROCESSING"
      const data = t.slice(5).trim();
      if (data === "[DONE]") break;
      payloads.push(JSON.parse(data));
    }
  }
  const chunks: string[] = [];
  let text = "";
  let cost: number | null = null;
  for (const p of payloads) {
    if (p.error) throw new Error(`Music generation failed: ${p.error.message ?? JSON.stringify(p.error)}`);
    for (const choice of p.choices ?? []) {
      const part = choice.delta ?? choice.message ?? {};
      if (typeof part.audio?.data === "string" && part.audio.data) chunks.push(part.audio.data);
      else if (typeof part.audio === "string" && part.audio) chunks.push(part.audio);
      if (typeof part.content === "string") text += part.content;
    }
    cost = costOf(p.usage) ?? cost;
  }
  return { chunks, text: text.trim(), cost };
}

/**
 * Chunks padded one by one must be decoded one by one: joining "QQ==" and "Qg==" first would
 * silently corrupt the audio.
 */
export function decodeChunks(chunks: string[]): Uint8Array {
  if (chunks.every((c) => c.length % 4 === 0)) return new Uint8Array(Buffer.concat(chunks.map((c) => Buffer.from(c, "base64"))));
  return new Uint8Array(Buffer.from(chunks.join(""), "base64"));
}

/** Names the container from its magic bytes; "pcm" means no header. */
export function audioKind(b: Uint8Array): "mp3" | "wav" | "flac" | "ogg" | "m4a" | "pcm" {
  const ascii = (from: number, to: number) => Buffer.from(b.subarray(from, to)).toString("latin1");
  if (ascii(0, 3) === "ID3" || (b.length > 1 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)) return "mp3";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "wav";
  if (ascii(0, 4) === "fLaC") return "flac";
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(4, 8) === "ftyp") return "m4a";
  return "pcm";
}

/** Wraps headerless 16-bit PCM as WAV. The rate and channels cannot be read from the bytes. */
export function wrapPcm(data: Uint8Array, rate = 48_000, channels = 2): Uint8Array {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "latin1");
  header.write("fmt ", 12, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(data.length, 40);
  return new Uint8Array(Buffer.concat([header, data]));
}
