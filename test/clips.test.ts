// Offline tests for the clip runner: the paid-job ledger, resume, reuse and the batch guard.
// mischief is faked, so nothing is fetched or billed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MischiefError, type MischiefRequest, type MischiefResult, type VideoJob } from "../src/mischief.ts";
import { clipHash, formatTotals, priceClips, runClips, type ClipSpec } from "../src/app/clips.ts";

const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
const IMG = new Uint8Array([0xff, 0xd8, 1, 2, 3]);

function specs(n: number, prompt = "slow push in"): ClipSpec[] {
  return Array.from({ length: n }, (_, i) => ({ key: `clip-${i + 1}`, image: IMG, prompt: `${prompt} ${i + 1}`, duration: 3, resolution: "480p" }));
}

type Plan = "ok" | "job-failed" | "poll-timeout" | "download-502" | "submit-401" | "submit-502";

function fakeMischief(plan: (n: number) => Plan = () => "ok") {
  const submits: MischiefRequest[] = [];
  const resumed: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const generate = async (req: MischiefRequest, opts: { onUpdate?: (j: VideoJob) => void } = {}): Promise<MischiefResult> => {
    submits.push(req);
    const n = submits.length;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      const kind = plan(n);
      if (kind === "submit-401") throw new MischiefError("OpenRouter 401 on POST /api/v1/videos: bad key", 401, undefined, undefined, "submit");
      if (kind === "submit-502") throw new MischiefError("OpenRouter 502 on POST /api/v1/videos", 502, undefined, undefined, "submit");
      const job: VideoJob = { id: `job-${n}`, polling_url: "", status: "pending" };
      opts.onUpdate?.(job);
      await new Promise((r) => setTimeout(r, 5));
      if (kind === "job-failed") throw new MischiefError(`Job job-${n} failed`, undefined, undefined, { ...job, status: "failed" }, "job");
      if (kind === "poll-timeout") throw new MischiefError(`Timed out waiting for job job-${n}`, undefined, undefined, { ...job, status: "in_progress" }, "poll");
      if (kind === "download-502") {
        const done = { ...job, status: "completed" as const, usage: { cost: 0.016 } };
        opts.onUpdate?.(done);
        throw new MischiefError("OpenRouter 502 on GET /content", 502, undefined, done, "download");
      }
      return {
        job: { ...job, status: "completed" },
        video: MP4,
        costUsd: 0.015,
        estimatedCostUsd: 0.015,
        wallTimeMs: 20_000,
        request: { prompt: req.prompt, duration: req.duration ?? 3, resolution: req.resolution ?? "480p" },
      };
    } finally {
      inFlight--;
    }
  };
  const resume = async (job: VideoJob | string) => {
    const id = typeof job === "string" ? job : job.id;
    resumed.push(id);
    return { job: { id, polling_url: "", status: "completed" as const }, video: MP4, costUsd: 0.015, wallTimeMs: 1000 };
  };
  return { generate, resume, submits, resumed, maxInFlight: () => maxInFlight };
}

const tempDir = () => mkdtemp(join(tmpdir(), "mischief-clips-"));

test("runs every clip, at most 3 at once, and records cost and wall time", async () => {
  const dir = await tempDir();
  const fake = fakeMischief();
  const { records, totals } = await runClips(specs(7), { dir, generate: fake.generate, resume: fake.resume });
  assert.equal(fake.submits.length, 7);
  assert.ok(fake.maxInFlight() <= 3, `max in flight ${fake.maxInFlight()}`);
  assert.ok(records.every((r) => r.status === "done" && r.video && existsSync(join(dir, r.video))));
  assert.equal(totals.costUsd, 0.105);
  assert.ok(records.every((r) => typeof r.wallTimeMs === "number"));
  const ledger = JSON.parse(await readFile(join(dir, "jobs.json"), "utf8"));
  assert.equal(Object.keys(ledger).length, 7);
  await rm(dir, { recursive: true });
});

test("a second run reuses every saved clip and pays nothing", async () => {
  const dir = await tempDir();
  const first = fakeMischief();
  await runClips(specs(3), { dir, generate: first.generate, resume: first.resume });
  const second = fakeMischief();
  const { records, totals } = await runClips(specs(3), { dir, generate: second.generate, resume: second.resume });
  assert.equal(second.submits.length, 0);
  assert.ok(records.every((r) => r.status === "cached" && r.firstCostUsd === 0.015));
  assert.equal(totals.costUsd, 0);
  assert.deepEqual(await priceClips(specs(3), dir), { clips: 3, toPay: 0, cached: 3, totalUsd: 0 });
  await rm(dir, { recursive: true });
});

test("changing the prompt or the image is a new clip", async () => {
  const a = specs(1)[0]!;
  assert.notEqual(clipHash(a), clipHash({ ...a, prompt: a.prompt + "!" }));
  assert.notEqual(clipHash(a), clipHash({ ...a, image: new Uint8Array([9]) }));
  assert.notEqual(clipHash(a), clipHash({ ...a, resolution: "720p" }));
  assert.equal(clipHash(a), clipHash({ ...a, key: "other-name" }));
});

test("a job submitted before a crash is resumed by id, not submitted again", async () => {
  const dir = await tempDir();
  const [spec] = specs(1);
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ [clipHash(spec!)]: { key: spec!.key, jobId: "job-from-crash", status: "submitted" } }));
  assert.equal((await priceClips([spec!], dir)).toPay, 0, "a submitted job is already paid for");
  const fake = fakeMischief();
  const { records, totals } = await runClips([spec!], { dir, generate: fake.generate, resume: fake.resume });
  assert.equal(fake.submits.length, 0);
  assert.deepEqual(fake.resumed, ["job-from-crash"]);
  assert.equal(records[0]!.status, "done");
  assert.equal(totals.costUsd, 0.015, "the resumed clip shows what it cost");
  assert.deepEqual([totals.newUsd, totals.resumedUsd], [0, 0.015], "but it was billed in the earlier run");
  assert.match(formatTotals(totals), /Paid this run: \$0\.000\. Collected \$0\.015 of clips submitted in an earlier run/);
  await rm(dir, { recursive: true });
});

test("failed submits that may have billed are shown as 'up to', not as paid", async () => {
  const dir = await tempDir();
  const fake = fakeMischief((n) => (n === 1 ? "ok" : "submit-502"));
  const { totals } = await runClips(specs(2), { dir, generate: fake.generate, resume: fake.resume, concurrency: 1 });
  assert.equal(totals.newUsd, 0.015);
  assert.equal(totals.mayBeBilledUsd, 0.015);
  assert.match(formatTotals(totals), /Paid this run: \$0\.015\. Up to \$0\.015 more for failed submits that may have been billed/);
  await rm(dir, { recursive: true });
});

test("the job id is in jobs.json before the first poll ends", async () => {
  const dir = await tempDir();
  let seenInLedger = false;
  const generate = async (req: MischiefRequest, opts: { onUpdate?: (j: VideoJob) => void } = {}): Promise<MischiefResult> => {
    opts.onUpdate?.({ id: "job-early", polling_url: "", status: "pending" });
    await new Promise((r) => setTimeout(r, 30));
    seenInLedger = (await readFile(join(dir, "jobs.json"), "utf8")).includes("job-early");
    return { job: { id: "job-early", polling_url: "", status: "completed" }, video: MP4, costUsd: 0.015, estimatedCostUsd: 0.015, wallTimeMs: 1, request: { prompt: req.prompt, duration: 3, resolution: "480p" } };
  };
  await runClips(specs(1), { dir, generate });
  assert.ok(seenInLedger);
  await rm(dir, { recursive: true });
});

test("a poll timeout is resumed once in the same run, with no second submit", async () => {
  const dir = await tempDir();
  const fake = fakeMischief(() => "poll-timeout");
  const { records } = await runClips(specs(1), { dir, generate: fake.generate, resume: fake.resume });
  assert.equal(fake.submits.length, 1);
  assert.deepEqual(fake.resumed, ["job-1"]);
  assert.equal(records[0]!.status, "done");
  await rm(dir, { recursive: true });
});

test("a clip that still fails after resume stays resumable on the next run", async () => {
  const dir = await tempDir();
  const fake = fakeMischief(() => "download-502");
  const failingResume = async () => {
    throw new MischiefError("still down", 502, undefined, { id: "job-1", polling_url: "", status: "completed", usage: { cost: 0.016 } }, "download");
  };
  const { records, totals } = await runClips(specs(1), { dir, generate: fake.generate, resume: failingResume });
  assert.equal(records[0]!.status, "failed");
  assert.equal(records[0]!.billing, "may_be_billed");
  assert.equal(totals.costUsd, 0.016, "billed and not downloaded: the cost still counts");
  const next = fakeMischief();
  const again = await runClips(specs(1), { dir, generate: next.generate, resume: next.resume });
  assert.equal(next.submits.length, 0);
  assert.deepEqual(next.resumed, ["job-1"]);
  assert.equal(again.records[0]!.status, "done");
  await rm(dir, { recursive: true });
});

test("a failed job is not paid for again unless retryFailed is set", async () => {
  const dir = await tempDir();
  const fake = fakeMischief(() => "job-failed");
  const first = await runClips(specs(1), { dir, generate: fake.generate, resume: fake.resume });
  assert.equal(first.records[0]!.status, "failed");
  assert.equal(first.records[0]!.billing, "not_billed");
  assert.equal(first.totals.costUsd, 0);
  const again = fakeMischief();
  const second = await runClips(specs(1), { dir, generate: again.generate, resume: again.resume });
  assert.equal(again.submits.length, 0);
  assert.match(second.records[0]!.error!, /earlier run/);
  const retry = fakeMischief();
  const third = await runClips(specs(1), { dir, generate: retry.generate, resume: retry.resume, retryFailed: true });
  assert.equal(retry.submits.length, 1);
  assert.equal(third.records[0]!.status, "done");
  await rm(dir, { recursive: true });
});

test("a bad key stops the batch: the rest are not submitted", async () => {
  const dir = await tempDir();
  const fake = fakeMischief(() => "submit-401");
  const { records } = await runClips(specs(8), { dir, generate: fake.generate, resume: fake.resume, concurrency: 1 });
  assert.equal(fake.submits.length, 1);
  assert.equal(records.filter((r) => r.status === "skipped").length, 7);
  assert.equal(records[0]!.billing, "not_billed");
  await rm(dir, { recursive: true });
});

test("an outage stops the batch after 3 server errors in a row and counts them as maybe billed", async () => {
  const dir = await tempDir();
  const fake = fakeMischief(() => "submit-502");
  const { records, totals } = await runClips(specs(10), { dir, generate: fake.generate, resume: fake.resume, concurrency: 1 });
  assert.equal(fake.submits.length, 3);
  assert.equal(records.filter((r) => r.status === "skipped").length, 7);
  assert.equal(totals.costUsd, 0.045, "may-be-billed submits are counted at the estimate");
  await rm(dir, { recursive: true });
});

test("stopping lets submitted clips finish and starts no new ones", async () => {
  const dir = await tempDir();
  const controller = new AbortController();
  const fake = fakeMischief();
  const { records } = await runClips(specs(6), {
    dir,
    generate: fake.generate,
    resume: fake.resume,
    signal: controller.signal,
    onUpdate: (r) => {
      if (r.status === "generating") controller.abort();
    },
  });
  assert.ok(fake.submits.length >= 1 && fake.submits.length <= 3);
  assert.equal(records.filter((r) => r.status === "done").length, fake.submits.length);
  assert.equal(records.filter((r) => r.status === "skipped").length, 6 - fake.submits.length);
  await rm(dir, { recursive: true });
});

test("two clips with the same inputs are made once and both get the video", async () => {
  const dir = await tempDir();
  const fake = fakeMischief();
  const same = specs(1)[0]!;
  const { records, totals } = await runClips([same, { ...same, key: "same-again" }], { dir, generate: fake.generate, resume: fake.resume });
  assert.equal(fake.submits.length, 1);
  assert.equal(records[1]!.status, "cached");
  assert.equal(records[1]!.video, records[0]!.video);
  assert.equal(totals.costUsd, 0.015);
  await rm(dir, { recursive: true });
});

test("keys must be unique and file-safe", async () => {
  const dir = await tempDir();
  await assert.rejects(runClips([...specs(1), ...specs(1)], { dir }), /used twice/);
  await assert.rejects(runClips([{ ...specs(1)[0]!, key: "../x" }], { dir }), /letters, digits/);
  await rm(dir, { recursive: true });
});

test("a corrupt ledger is reported, not silently replaced", async () => {
  const dir = await tempDir();
  await writeFile(join(dir, "jobs.json"), "{not json");
  await assert.rejects(runClips(specs(1), { dir }), /not valid JSON/);
  await rm(dir, { recursive: true });
});

test("a resumed job whose output expired counts its reported cost and is not resumed again", async () => {
  const dir = await tempDir();
  const fake = fakeMischief(() => "poll-timeout");
  const [spec] = specs(1);
  await runClips([spec!], { dir, generate: fake.generate, resume: async () => { throw new MischiefError("Timed out", undefined, undefined, { id: "job-1", polling_url: "", status: "in_progress" }, "poll"); } });
  let calls = 0;
  const expired = async () => {
    calls++;
    const job: VideoJob = { id: "job-1", polling_url: "", status: "completed", usage: { cost: 0.02 }, expires_at: 1 };
    throw new MischiefError("OpenRouter 410 on GET /content", 410, undefined, job, "download");
  };
  const { records } = await runClips([spec!], { dir, generate: fake.generate, resume: expired });
  assert.equal(records[0]!.status, "failed");
  assert.equal(records[0]!.costUsd, 0.02, "the reported cost, not the estimate");
  assert.equal(records[0]!.costIsEstimate, false);
  const ledger = JSON.parse(await readFile(join(dir, "jobs.json"), "utf8"));
  assert.equal(Object.values(ledger as Record<string, { status: string }>)[0]!.status, "failed");
  await runClips([spec!], { dir, generate: fake.generate, resume: expired });
  assert.equal(calls, 1, "an expired job is not resumed on the next run");
  await rm(dir, { recursive: true, force: true });
});
