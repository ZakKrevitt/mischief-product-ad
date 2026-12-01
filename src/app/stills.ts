/**
 * Start stills from an image model on OpenRouter, for when you have no photo of your own.
 *
 * Tested on 2026-12-01: google/gemini-3-pro-image through POST /api/v1/chat/completions with
 * modalities ["image","text"] and image_config {"aspect_ratio":"16:9"}. The image comes back as
 * a data: URL in choices[0].message.images[0].image_url.url. About $0.14 per image.
 *
 * Each still is saved next to a .json with its prompt and cost. If the file already exists it is
 * reused and nothing is sent, so a rerun never pays twice. A request is never retried
 * automatically: each one is a paid generation.
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const STILL_MODEL = "google/gemini-3-pro-image";
/** Price-table estimate when OpenRouter reports no cost. */
export const STILL_ESTIMATE_USD = 0.14;

export interface StillResult {
  path: string;
  cached: boolean;
  costUsd: number;
  costIsEstimate: boolean;
  wallTimeMs: number;
}

export interface StillOptions {
  model?: string;
  aspectRatio?: "16:9" | "1:1" | "4:3" | "3:2";
  /** Optional input images (bytes) sent with the prompt, such as a real product photo. */
  images?: Uint8Array[];
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

export async function makeStill(prompt: string, out: string, opts: StillOptions = {}): Promise<StillResult> {
  // Already made: reuse it, send nothing.
  if (existsSync(out)) return { path: out, cached: true, costUsd: 0, costIsEstimate: false, wallTimeMs: 0 };
  const apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.");
  const model = opts.model ?? STILL_MODEL;
  const started = Date.now();
  const content = opts.images?.length
    ? [
        { type: "text", text: prompt },
        ...opts.images.map((img) => ({ type: "image_url", image_url: { url: `data:${mime(img)};base64,${Buffer.from(img).toString("base64")}` } })),
      ]
    : prompt;
  const res = await (opts.fetch ?? fetch)(`${opts.baseUrl ?? "https://openrouter.ai"}/api/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-Title": "mischief-kits" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content }],
      modalities: ["image", "text"],
      image_config: { aspect_ratio: opts.aspectRatio ?? "16:9" },
      usage: { include: true },
    }),
  });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`OpenRouter ${res.status} on the still: ${text.slice(0, 300)}`);
  }
  if (!res.ok || body.error) {
    throw new Error(`OpenRouter ${res.status} on the still: ${body.error?.message ?? text.slice(0, 300)}${res.status >= 500 ? " It may still bill: check https://openrouter.ai/activity before running it again." : ""}`);
  }
  const url: string = body.choices?.[0]?.message?.images?.[0]?.image_url?.url ?? "";
  const m = url.match(/^data:image\/[\w+.-]+;base64,(.+)$/);
  if (!m) throw new Error("The image model answered without an image. It may have billed for the text: check https://openrouter.ai/activity.");
  const cost = typeof body.usage?.cost === "number" ? body.usage.cost : null;
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, Buffer.from(m[1]!, "base64"));
  const result: StillResult = {
    path: out,
    cached: false,
    costUsd: cost ?? STILL_ESTIMATE_USD,
    costIsEstimate: cost === null,
    wallTimeMs: Date.now() - started,
  };
  await writeFile(`${out}.json`, JSON.stringify({ model, prompt, costUsd: result.costUsd, costIsEstimate: result.costIsEstimate, createdAt: new Date().toISOString() }, null, 2) + "\n");
  return result;
}

function mime(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0x52 && bytes[1] === 0x49) return "image/webp";
  return "image/jpeg";
}
