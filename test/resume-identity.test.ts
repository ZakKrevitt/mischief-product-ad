import { test } from "node:test";
import assert from "node:assert/strict";
import { resume, resumableJob } from "../src/mischief.ts";

test("an initial resume read failure preserves the paid job and retries never submit", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const methods: string[] = [];
  let healthy = false;
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    methods.push(init.method ?? "GET");
    if (!healthy) return new Response("unavailable", { status: 503 });
    if (String(url).includes("/content")) return new Response(new Uint8Array([1, 2]));
    return Response.json({ id: "paid-1", status: "completed", polling_url: "/api/v1/videos/paid-1", usage: { cost: 0.015 } });
  }) as typeof fetch;
  const opts = { apiKey: "test", retryBaseMs: 0, pollIntervalMs: 0 };
  let saved;
  try { await resume("paid-1", opts); assert.fail("expected a read failure"); }
  catch (err) { saved = resumableJob(err); }
  assert.equal(saved?.id, "paid-1");
  healthy = true;
  const result = await resume(saved!, opts);
  assert.equal(result.job.id, "paid-1");
  assert.deepEqual([...result.video], [1, 2]);
  assert.equal(methods.includes("POST"), false);
});
