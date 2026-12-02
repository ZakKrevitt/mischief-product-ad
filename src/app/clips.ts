/**
 * Runs a batch of mischief clips so that a rerun never pays twice.
 *
 * Every clip is keyed by a hash of exactly what is sent (model, prompt, duration, resolution
 * and the start image bytes). A ledger, jobs.json in the output folder, records each job id the
 * moment OpenRouter accepts the submit. On the next run, for each clip:
 *
 *   video already saved          reuse it, nothing is sent ("cached")
 *   job id saved, no video yet   resume(jobId): poll and download, no new submit
 *   failed before                left alone unless retryFailed is set (a retry is a new paid clip)
 *   nothing saved                submit
 *
 * At most 3 clips run at once. createBatchGuard() stops new submits on a bad key, no credits,
 * or an outage. A submitted clip is always polled to the end, because it is paid for.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MISCHIEF_MODEL,
  MischiefError,
  billingOutcome,
  createBatchGuard,
  downloadExpired,
  estimateCostUsd,
  generate as mischiefGenerate,
  mapWithConcurrency,
  resume as mischiefResume,
  resumableJob,
  type ClientOptions,
  type Duration,
  type MischiefRequest,
  type MischiefResult,
  type Resolution,
  type VideoJob,
} from "../mischief.ts";

export const CONCURRENCY = 3;

export interface ClipSpec {
  /** A name that is unique in the batch and safe as a file name, such as "turntable" or "beat-2-take-1". */
  key: string;
  /** The start frame, already 16:9 (JPEG or PNG bytes). */
  image: Uint8Array;
  prompt: string;
  duration: Duration;
  resolution: Resolution;
  /**
   * Set it to ask for several takes of the same inputs (1, 2, 3...). Takes with the same inputs
   * and the same take number are one clip; a different take number is a new, paid clip, since
   * the seed does not repeat. Left out, the hash is the same as before takes existed.
   */
  take?: number;
}

export type ClipStatus = "queued" | "generating" | "done" | "cached" | "failed" | "skipped";

export interface ClipRecord {
  key: string;
  hash: string;
  prompt: string;
  duration: Duration;
  resolution: Resolution;
  status: ClipStatus;
  /** File name of the MP4, inside the batch folder. */
  video?: string;
  jobId?: string;
  /** What this run paid for the clip: OpenRouter's reported cost, or the price-table estimate. 0 when cached. */
  costUsd: number;
  /** True when costUsd is the estimate because OpenRouter reported none. */
  costIsEstimate: boolean;
  /** What the clip cost when it was first made (shown for cached clips). */
  firstCostUsd?: number;
  /** Submit (or resume) to saved, in ms. */
  wallTimeMs: number | null;
  error?: string;
  /** For failed clips: whether OpenRouter may have charged for it. */
  billing?: "not_billed" | "may_be_billed";
  /** Collected from a job submitted in an earlier run. */
  resumed?: boolean;
}

export interface BatchTotals {
  clips: number;
  done: number;
  cached: number;
  failed: number;
  skipped: number;
  /** Everything counted in this run: newUsd + resumedUsd + mayBeBilledUsd. */
  costUsd: number;
  /** Clips submitted and finished in this run. */
  newUsd: number;
  /** Jobs submitted in an earlier, interrupted run and collected now: billed back then. */
  resumedUsd: number;
  /** Estimates for failed submits that may or may not have been billed. */
  mayBeBilledUsd: number;
  wallTimeMs: number;
}

interface LedgerEntry {
  key: string;
  jobId?: string;
  submittedAt?: string;
  status: "submitted" | "done" | "failed";
  video?: string;
  costUsd?: number;
  billing?: "not_billed" | "may_be_billed";
  error?: string;
}

type Ledger = Record<string, LedgerEntry>;

export interface RunClipsOptions {
  /** Folder for the MP4s and jobs.json. */
  dir: string;
  concurrency?: number;
  /** Submit clips that failed in an earlier run again. Each is a new paid clip. */
  retryFailed?: boolean;
  /** Stops new submits. Clips already submitted are still finished and saved. */
  signal?: AbortSignal;
  onUpdate?: (record: ClipRecord) => void;
  clientOptions?: ClientOptions;
  /** Injected in tests. */
  generate?: (req: MischiefRequest, opts: ClientOptions) => Promise<MischiefResult>;
  resume?: (job: VideoJob | string, opts?: ClientOptions) => Promise<Pick<MischiefResult, "job" | "video" | "costUsd" | "wallTimeMs">>;
}

/** The hash of everything a clip's output depends on. Same inputs, same hash, never paid twice. */
export function clipHash(spec: Pick<ClipSpec, "image" | "prompt" | "duration" | "resolution" | "take"> & { key?: string }): string {
  const fields: unknown[] = [MISCHIEF_MODEL, spec.prompt, spec.duration, spec.resolution];
  if (spec.take !== undefined) fields.push(spec.take);
  return createHash("sha256")
    .update(JSON.stringify(fields))
    .update(spec.image)
    .digest("hex")
    .slice(0, 16);
}

/** What a batch costs before anything runs, leaving out clips already saved in `dir`. */
export async function priceClips(specs: ClipSpec[], dir: string): Promise<{ clips: number; toPay: number; cached: number; totalUsd: number }> {
  const ledger = await readLedger(dir);
  let toPay = 0;
  let totalUsd = 0;
  for (const spec of specs) {
    const entry = ledger[clipHash(spec)];
    if (entry?.status === "done" && entry.video && existsSync(join(dir, entry.video))) continue;
    if (entry?.jobId && entry.status === "submitted") continue; // already paid, will be resumed
    toPay++;
    totalUsd += estimateCostUsd(spec.duration, spec.resolution);
  }
  return { clips: specs.length, toPay, cached: specs.length - toPay, totalUsd: round(totalUsd) };
}

export async function runClips(specs: ClipSpec[], opts: RunClipsOptions): Promise<{ records: ClipRecord[]; totals: BatchTotals }> {
  const keys = new Set<string>();
  for (const s of specs) {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(s.key)) throw new Error(`Clip key "${s.key}" must be letters, digits, dot, dash or underscore.`);
    if (keys.has(s.key)) throw new Error(`Clip key "${s.key}" is used twice.`);
    keys.add(s.key);
  }
  await mkdir(opts.dir, { recursive: true });
  const generate = opts.generate ?? mischiefGenerate;
  const resumeJob = opts.resume ?? mischiefResume;
  const ledger = await readLedger(opts.dir);

  // Ledger writes are chained, so two clips never write jobs.json at once.
  let writing = Promise.resolve();
  const persist = () => {
    const snapshot = JSON.stringify(ledger, null, 2) + "\n";
    writing = writing.then(async () => {
      const tmp = join(opts.dir, "jobs.json.tmp");
      await writeFile(tmp, snapshot);
      await rename(tmp, join(opts.dir, "jobs.json"));
    });
    return writing;
  };

  const records: ClipRecord[] = specs.map((s) => ({
    key: s.key,
    hash: clipHash(s),
    prompt: s.prompt,
    duration: s.duration,
    resolution: s.resolution,
    status: "queued",
    costUsd: 0,
    costIsEstimate: false,
    wallTimeMs: null,
  }));
  const emit = (r: ClipRecord) => opts.onUpdate?.({ ...r });

  const guard = createBatchGuard();
  let stopReason: string | null = null;
  const started = Date.now();

  // Two clips with the same inputs (the same photo twice, say) are made once: the later ones
  // reuse the first one's video after the batch, instead of submitting and paying again.
  const firstOf = new Map<string, number>();
  const duplicates: number[] = [];
  records.forEach((r, i) => (firstOf.has(r.hash) ? duplicates.push(i) : firstOf.set(r.hash, i)));
  const unique = specs.map((spec, i) => ({ spec, i })).filter(({ i }) => !duplicates.includes(i));

  await mapWithConcurrency(unique, opts.concurrency ?? CONCURRENCY, async ({ spec, i }) => {
    const rec = records[i]!;
    const entry = ledger[rec.hash];
    const file = `${spec.key}.mp4`;
    const estimate = estimateCostUsd(spec.duration, spec.resolution);

    if (entry?.status === "done" && entry.video && existsSync(join(opts.dir, entry.video))) {
      Object.assign(rec, { status: "cached", video: entry.video, jobId: entry.jobId, firstCostUsd: entry.costUsd });
      return emit(rec);
    }
    if (entry?.status === "failed" && !opts.retryFailed) {
      Object.assign(rec, { status: "failed", error: `Failed in an earlier run: ${entry.error ?? "no reason saved"}. Pass retryFailed to pay for it again.`, billing: entry.billing });
      return emit(rec);
    }

    const resuming = entry?.status === "submitted" && entry.jobId;
    if (!resuming && (opts.signal?.aborted || stopReason)) {
      Object.assign(rec, { status: "skipped", error: stopReason ?? "Stopped before it was submitted." });
      return emit(rec);
    }

    rec.status = "generating";
    emit(rec);
    const clipStarted = Date.now();
    let result: Pick<MischiefResult, "job" | "video" | "costUsd" | "wallTimeMs"> | null = null;
    let failure: unknown = null;
    let lastJob: VideoJob | undefined;

    try {
      if (resuming) {
        rec.jobId = entry!.jobId;
        rec.resumed = true;
        result = await resumeJob(entry!.jobId!, opts.clientOptions);
      } else {
        let saved = false;
        result = await generate(
          { image: spec.image, prompt: spec.prompt, duration: spec.duration, resolution: spec.resolution },
          {
            ...opts.clientOptions,
            onUpdate: (job) => {
              lastJob = job;
              rec.jobId = job.id;
              // The first update is the accepted submit: save the job id before the first poll.
              if (!saved) {
                saved = true;
                ledger[rec.hash] = { key: spec.key, jobId: job.id, submittedAt: new Date().toISOString(), status: "submitted" };
                void persist();
              }
              opts.clientOptions?.onUpdate?.(job);
            },
          },
        );
      }
    } catch (err) {
      failure = err;
      // A poll or download failure: the job exists and may be billed. Finish it by id, once.
      const job = resumableJob(err);
      if (job) {
        try {
          result = await resumeJob(job, opts.clientOptions);
          failure = null;
        } catch (again) {
          failure = again;
        }
      }
    }

    if (failure !== null || !result) {
      if (guard.failed(failure) && stopReason === null) stopReason = `Stopped the batch after: ${(failure as Error).message}`;
      const billing = billingOutcome(failure);
      // The job the failure was about, even when its output has expired and it cannot be resumed.
      const job = failedJob(failure) ?? lastJob;
      const expired = downloadExpired(failure);
      if (job?.status === "completed") {
        // Billed, then the download failed: count what it cost.
        const cost = typeof job.usage?.cost === "number" ? job.usage.cost : null;
        rec.costUsd = cost ?? estimate;
        rec.costIsEstimate = cost === null;
      } else if (billing === "may_be_billed") {
        rec.costUsd = estimate;
        rec.costIsEstimate = true;
      }
      Object.assign(rec, { status: "failed", error: (failure as Error)?.message ?? String(failure), billing });
      // A job that may still finish keeps status "submitted", so the next run resumes it instead of paying again.
      const stillRunning = rec.jobId && resumableJob(failure) && job?.status !== "completed";
      ledger[rec.hash] = stillRunning
        ? { key: spec.key, jobId: rec.jobId, submittedAt: ledger[rec.hash]?.submittedAt, status: "submitted", error: rec.error }
        : job?.status === "completed" && rec.jobId && !expired
          ? { key: spec.key, jobId: rec.jobId, status: "submitted", costUsd: rec.costUsd, error: rec.error }
          : { key: spec.key, jobId: rec.jobId, status: "failed", billing, costUsd: rec.costUsd || undefined, error: rec.error };
      await persist();
      return emit(rec);
    }

    guard.succeeded();
    await writeFile(join(opts.dir, file), result.video);
    rec.costUsd = result.costUsd ?? estimate;
    rec.costIsEstimate = result.costUsd === null;
    rec.wallTimeMs = Date.now() - clipStarted;
    Object.assign(rec, { status: "done", video: file, jobId: result.job.id });
    ledger[rec.hash] = { key: spec.key, jobId: result.job.id, submittedAt: ledger[rec.hash]?.submittedAt, status: "done", video: file, costUsd: rec.costUsd };
    await persist();
    emit(rec);
  });

  for (const i of duplicates) {
    const rec = records[i]!;
    const first = records[firstOf.get(rec.hash)!]!;
    if (first.video) Object.assign(rec, { status: "cached", video: first.video, jobId: first.jobId, firstCostUsd: first.costUsd || first.firstCostUsd });
    else Object.assign(rec, { status: first.status === "failed" ? "failed" : "skipped", error: `Same inputs as ${first.key}: ${first.error ?? "not made"}` });
    emit(rec);
  }

  await writing;
  const count = (s: ClipStatus) => records.filter((r) => r.status === s).length;
  return {
    records,
    totals: {
      clips: records.length,
      done: count("done"),
      cached: count("cached"),
      failed: count("failed"),
      skipped: count("skipped"),
      costUsd: round(records.reduce((s, r) => s + r.costUsd, 0)),
      newUsd: round(records.filter((r) => r.status === "done" && !r.resumed).reduce((s, r) => s + r.costUsd, 0)),
      resumedUsd: round(records.filter((r) => r.resumed && r.status === "done").reduce((s, r) => s + r.costUsd, 0)),
      mayBeBilledUsd: round(records.filter((r) => r.status === "failed").reduce((s, r) => s + r.costUsd, 0)),
      wallTimeMs: Date.now() - started,
    },
  };
}

export function formatTotals(t: BatchTotals): string {
  const parts = [`${t.done} made`];
  if (t.cached) parts.push(`${t.cached} reused`);
  if (t.failed) parts.push(`${t.failed} failed`);
  if (t.skipped) parts.push(`${t.skipped} not started`);
  let cost = `Paid this run: $${t.newUsd.toFixed(3)}.`;
  if (t.resumedUsd) cost += ` Collected $${t.resumedUsd.toFixed(3)} of clips submitted in an earlier run (billed then).`;
  if (t.mayBeBilledUsd) cost += ` Up to $${t.mayBeBilledUsd.toFixed(3)} more for failed submits that may have been billed: check https://openrouter.ai/activity.`;
  return `${parts.join(", ")}. ${cost} Wall time ${(t.wallTimeMs / 1000).toFixed(0)} s.`;
}

/** The job a failed poll or download was about. Unlike resumableJob, it is kept when the output has expired. */
function failedJob(err: unknown): VideoJob | undefined {
  if (!(err instanceof MischiefError) || !err.job) return undefined;
  return err.phase === "poll" || err.phase === "download" ? err.job : undefined;
}

async function readLedger(dir: string): Promise<Ledger> {
  try {
    return JSON.parse(await readFile(join(dir, "jobs.json"), "utf8")) as Ledger;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${join(dir, "jobs.json")} is not valid JSON. It records paid jobs: fix it by hand rather than deleting it.`);
  }
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}
