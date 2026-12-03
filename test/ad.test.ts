import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { MischiefError, type MischiefRequest, type MischiefResult, type VideoJob } from "../src/mischief.ts";
import { acceptClaim, AdStore, cutAd, makeMusicTrack, makeTakes, makeVoice, planAd, priceTakes, star, totalCost, type Ad } from "../src/app/ad.ts";
import { closingCard, cutArgs, hasFfmpeg, mediaSeconds, planCut, renderCut, wrapName } from "../src/app/cut.ts";
import { audioKind, chatJson, decodeChunks, music, parseAudioStream, speech, wrapPcm, type Paid } from "../src/app/openrouter.ts";
import { findJsonLdProduct, formatPrice, plain, readProduct } from "../src/app/product.ts";
import { checkClaims, KEEP_THE_PRODUCT, motionPrompt, parseScript } from "../src/app/script.ts";
import { createApp } from "../src/app/server.ts";

const temp = () => mkdtemp(join(tmpdir(), "ad-"));
const ffmpeg = await hasFfmpeg();

async function photo(color = "#88aacc", w = 800, h = 800): Promise<Buffer> {
  const dot = await sharp({ create: { width: w / 4, height: h / 4, channels: 3, background: "#202020" } }).png().toBuffer();
  return sharp({ create: { width: w, height: h, channels: 3, background: color } }).composite([{ input: dot, left: Math.round(w / 3), top: Math.round(h / 3) }]).jpeg().toBuffer();
}

/** A product.json in a temp folder, like samples/tidepool-lamp. */
async function productFile(dir: string, extra: object = {}) {
  await writeFile(join(dir, "lamp.jpg"), await photo());
  const file = join(dir, "product.json");
  await writeFile(
    file,
    JSON.stringify({
      title: "Tidepool lamp",
      price: "148",
      currency: "USD",
      description: "<p>Five hand-blown glass pebbles on a brushed brass base.</p><p>A dimmable warm LED (2700K). USB-C powered.</p>",
      details: ["Height 38 cm"],
      images: ["lamp.jpg"],
      ...extra,
    }),
  );
  return file;
}

const SCRIPT = {
  beats: [
    { voice: "Five pebbles of hand-blown glass.", shot: "The lamp on a plinth.", motion: "slow push in" },
    { voice: "A warm glow you can dim.", shot: "The lamp at dusk.", motion: "light sweeps across the glass" },
    { voice: "Powered by USB-C.", shot: "The base.", motion: "slow orbit to the left" },
  ],
  closing: "The Tidepool lamp.",
  claims: [
    { text: "The pebbles are hand-blown glass", quote: "Five hand-blown glass pebbles" },
    { text: "Dimmable", quote: "A dimmable warm LED" },
    { text: "USB-C powered", quote: "USB-C powered" },
  ],
};

function fakeChat(value: unknown = SCRIPT) {
  let calls = 0;
  const chat = (async () => {
    calls++;
    return { value, model: "test/chat", costUsd: 0.001, costIsEstimate: false, wallTimeMs: 5 } satisfies Paid<unknown>;
  }) as typeof chatJson;
  return { chat, calls: () => calls };
}

function fakeGenerate(clip?: Uint8Array) {
  const requests: MischiefRequest[] = [];
  const generate = async (req: MischiefRequest, opts: { onUpdate?: (j: VideoJob) => void } = {}): Promise<MischiefResult> => {
    requests.push(req);
    const id = `job-${requests.length}`;
    opts.onUpdate?.({ id, polling_url: "", status: "pending" });
    return { job: { id, polling_url: "", status: "completed" }, video: clip ?? new Uint8Array([0, 0, 0, 24]), costUsd: 0.05, estimatedCostUsd: 0.05, wallTimeMs: 3, request: { prompt: req.prompt, duration: 5, resolution: "720p" } };
  };
  return { generate, requests };
}

// Product reading

test("a product .json file: title, price with currency, plain description, page text, local image paths", async () => {
  const dir = await temp();
  const p = await readProduct(await productFile(dir));
  assert.equal(p.title, "Tidepool lamp");
  assert.equal(p.price, "$148.00");
  assert.match(p.description, /^Five hand-blown glass pebbles on a brushed brass base\.\nA dimmable/);
  assert.match(p.pageText, /Height 38 cm/);
  assert.equal(p.images[0], join(dir, "lamp.jpg"));
});

test("a Shopify product URL reads /products/<handle>.json", async () => {
  const seen: string[] = [];
  const fetch = (async (url: string) => {
    seen.push(url);
    return new Response(JSON.stringify({ product: { title: "Moss stool", body_html: "<p>Oak &amp; wool.</p>", variants: [{ price: "90.00" }, { price: "80.00" }], images: [{ src: "//cdn.shopify.com/x.jpg" }], options: [{ name: "Colour", values: ["Moss"] }] } }));
  }) as typeof globalThis.fetch;
  const p = await readProduct("shop.example.com/products/moss-stool?variant=1", { fetch });
  assert.equal(seen[0], "https://shop.example.com/products/moss-stool.json");
  assert.equal(p.price, "80.00");
  assert.equal(p.description, "Oak & wool.");
  assert.deepEqual(p.images, ["https://cdn.shopify.com/x.jpg"]);
  assert.match(p.pageText, /Colour: Moss/);
});

test("any other page: the schema.org Product in JSON-LD, inside @graph too", async () => {
  const html = `<html><head><meta name="description" content="Hand-thrown in Lisbon.">
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebPage"},{"@type":"Product","name":"Salt bowl","description":"Stoneware, glazed inside.","image":["/img/bowl.jpg"],"offers":{"@type":"Offer","price":"32","priceCurrency":"EUR"}}]}</script></head></html>`;
  const fetch = (async (url: string) => (url.endsWith(".json") ? new Response("nope", { status: 404 }) : new Response(html))) as typeof globalThis.fetch;
  const p = await readProduct("https://pots.example/products/salt-bowl", { fetch });
  assert.equal(p.title, "Salt bowl");
  assert.equal(p.price, "€32.00");
  assert.deepEqual(p.images, ["https://pots.example/img/bowl.jpg"]);
  assert.match(p.pageText, /Hand-thrown in Lisbon/);
  assert.equal(findJsonLdProduct("<p>no data</p>"), null);
  await assert.rejects(readProduct("https://x.example/about", { fetch: (async () => new Response("<p>hi</p>")) as typeof globalThis.fetch }), /no schema.org Product/);
});

test("prices and plain text", () => {
  assert.equal(formatPrice("1,200", "USD"), "$1200.00");
  assert.equal(formatPrice(5000, "JPY"), "¥5000");
  assert.equal(formatPrice(12, "CHF"), "12.00 CHF");
  assert.equal(formatPrice("9.5", null), "9.50");
  assert.equal(plain("<ul><li>One</li><li>Two&nbsp;x</li></ul>"), "One\nTwo x");
});

// The script

test("claims are checked against the page, ignoring case and punctuation; a made-up quote is not supported", () => {
  const claims = checkClaims(
    [
      { text: "dimmable", quote: "a Dimmable warm LED" },
      { text: "Award-winning", quote: "winner of the 2026 design award" },
      { text: "too short", quote: "a" },
    ],
    "A dimmable warm LED (2700K).",
  );
  assert.deepEqual(claims.map((c) => c.supported), [true, false, false]);
});

test("a script needs beats with voice and motion and a closing line; motion prompts keep the product", async () => {
  const product = await readProduct(await productFile(await temp()));
  const s = parseScript(SCRIPT, product);
  assert.equal(s.beats.length, 3);
  assert.ok(s.claims.every((c) => c.supported));
  assert.throws(() => parseScript({ beats: [SCRIPT.beats[0]], closing: "x" }, product), /2 to 5 beats/);
  assert.throws(() => parseScript({ ...SCRIPT, closing: "" }, product), /closing/);
  const prompt = motionPrompt(SCRIPT.beats[0]!);
  assert.ok(prompt.startsWith("slow push in, smooth and steady; "));
  assert.ok(prompt.endsWith(`${KEEP_THE_PRODUCT}.`));
});

// OpenRouter calls (faked)

test("chatJson reads JSON out of a fenced answer and reports the cost", async () => {
  let body: any;
  const fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: '```json\n{"a":1}\n```' } }], usage: { cost: 0.0012 } }));
  }) as typeof globalThis.fetch;
  const r = await chatJson("sys", "user", { apiKey: "k", fetch });
  assert.deepEqual(r.value, { a: 1 });
  assert.equal(r.costUsd, 0.0012);
  assert.equal(r.costIsEstimate, false);
  assert.equal(body.messages[0].role, "system");
  const bad = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "sorry" } }] }))) as typeof globalThis.fetch;
  await assert.rejects(chatJson("s", "u", { apiKey: "k", fetch: bad }), /did not answer with JSON/);
  const down = (async () => new Response(JSON.stringify({ error: { message: "upstream" } }), { status: 502 })) as typeof globalThis.fetch;
  await assert.rejects(chatJson("s", "u", { apiKey: "k", fetch: down }), /502.*may still bill/);
});

test("audio stream: chunks decoded one by one, text and cost kept, comments skipped", () => {
  const sse = [
    ": OPENROUTER PROCESSING",
    `data: ${JSON.stringify({ choices: [{ delta: { content: "A calm track" } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: Buffer.from("A").toString("base64") } } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: Buffer.from("B").toString("base64") } } }], usage: { cost: 0.04 } })}`,
    "data: [DONE]",
  ].join("\n");
  const { chunks, text, cost } = parseAudioStream(sse);
  assert.deepEqual(chunks, ["QQ==", "Qg=="]);
  assert.equal(Buffer.from(decodeChunks(chunks)).toString(), "AB");
  assert.equal(text, "A calm track");
  assert.equal(cost, 0.04);
  assert.throws(() => parseAudioStream(`data: ${JSON.stringify({ error: { message: "quota" } })}`), /quota/);
});

test("audio containers are named from their bytes; headerless PCM becomes 48 kHz stereo WAV", () => {
  assert.equal(audioKind(new Uint8Array([0x49, 0x44, 0x33, 4])), "mp3");
  assert.equal(audioKind(new Uint8Array([0xff, 0xfb, 0x90, 0])), "mp3");
  const wav = wrapPcm(new Uint8Array(48_000 * 4));
  assert.equal(audioKind(wav), "wav");
  assert.equal(Buffer.from(wav).readUInt32LE(24), 48_000);
  assert.equal(Buffer.from(wav).readUInt16LE(22), 2);
  assert.equal(audioKind(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])), "pcm");
});

test("music: streamed PCM comes back as WAV with the reported cost; speech returns mp3 bytes", async () => {
  const pcm = Buffer.alloc(4800, 1).toString("base64");
  const fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/audio/speech")) {
      assert.equal(body.voice, "george");
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0]));
    }
    assert.equal(body.stream, true);
    assert.deepEqual(body.modalities, ["text", "audio"]);
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { audio: { data: pcm } } }], usage: { cost: 0.04 } })}\n\ndata: [DONE]\n`);
  }) as typeof globalThis.fetch;
  const m = await music("calm", { apiKey: "k", fetch });
  assert.equal(m.value.ext, "wav");
  assert.equal(m.costUsd, 0.04);
  const s = await speech("Hello.", { apiKey: "k", fetch });
  assert.equal(s.value.ext, "mp3");
  assert.equal(s.costIsEstimate, true);
  await assert.rejects(speech("  ", { apiKey: "k", fetch }), /empty/);
});

// The ad folder

async function plannedAd(extra: object = {}) {
  const root = await temp();
  const store = new AdStore(join(root, "ads"));
  const file = await productFile(root, extra);
  const chat = fakeChat();
  const { ad } = await planAd(store, file, { chat: chat.chat });
  return { root, store, file, chat, ad };
}

test("plan: copies the photos, writes the script once, frames each beat at 16:9; a rerun sends nothing", async () => {
  const { store, file, chat, ad } = await plannedAd();
  assert.equal(ad.id, "tidepool-lamp");
  assert.equal(chat.calls(), 1);
  assert.equal(ad.beats.length, 3);
  const meta = await sharp(join(store.dir(ad.id), ad.beats[0]!.frame)).metadata();
  assert.deepEqual([meta.width, meta.height], [1280, 720]);
  assert.equal(ad.costs.length, 1);
  const again = await planAd(store, file, { chat: chat.chat });
  assert.equal(again.scriptCached, true);
  assert.equal(chat.calls(), 1);
  await planAd(store, file, { chat: chat.chat, rewrite: true });
  assert.equal(chat.calls(), 2);
});

test("takes: 3 per beat are 3 different paid clips; a rerun pays nothing; starring needs a finished take", async () => {
  const { store, ad } = await plannedAd();
  const price = await priceTakes(store, ad);
  assert.deepEqual([price.clips, price.toPay], [9, 9]);
  assert.equal(price.totalUsd, 0.45);
  const fake = fakeGenerate();
  const totals = await makeTakes(store, ad, { generate: fake.generate });
  assert.equal(totals.done, 9);
  assert.equal(fake.requests.length, 9);
  assert.ok(fake.requests.every((r) => r.prompt.includes(KEEP_THE_PRODUCT)));
  assert.equal(totalCost(ad), 0.451);

  const saved = await store.load(ad.id);
  const again = fakeGenerate();
  const t2 = await makeTakes(store, saved, { generate: again.generate });
  assert.equal(again.requests.length, 0);
  assert.equal(t2.cached, 9);
  assert.equal(totalCost(saved), 0.451);

  star(saved, 2, 3);
  assert.equal(saved.beats[1]!.starred, 3);
  assert.throws(() => star(saved, 2, 4), /no finished take 4/);
  assert.throws(() => star(saved, 9, 1), /No beat 9/);
});

test("a take billed but not downloaded stays in the ad's total, once, and is replaced when collected", async () => {
  const { store, ad } = await plannedAd();
  const billed = { polling_url: "", status: "completed" as const, usage: { cost: 0.05 } };
  const generate = async (_req: MischiefRequest, opts: { onUpdate?: (j: VideoJob) => void } = {}): Promise<MischiefResult> => {
    opts.onUpdate?.({ id: "job-1", polling_url: "", status: "pending" });
    throw new MischiefError("OpenRouter 502 on GET /content", 502, undefined, { id: "job-1", ...billed }, "download");
  };
  const resume = async (job: VideoJob | string): Promise<MischiefResult> => {
    throw new MischiefError("still down", 502, undefined, { id: typeof job === "string" ? job : job.id, ...billed }, "download");
  };
  const first = await makeTakes(store, ad, { takes: 1, beats: [1], generate, resume });
  assert.equal(first.failed, 1);
  assert.equal(totalCost(ad), 0.051, "script + the billed take");
  assert.equal(ad.costs.filter((c) => c.maybeBilled).length, 1);

  const saved = await store.load(ad.id);
  const collect = async (job: VideoJob | string): Promise<MischiefResult> => ({
    job: { id: typeof job === "string" ? job : job.id, ...billed }, video: new Uint8Array([0, 0, 0, 24]), costUsd: 0.05, estimatedCostUsd: 0.05, wallTimeMs: 3, request: { prompt: "", duration: 5, resolution: "720p" },
  });
  const fresh = fakeGenerate();
  const second = await makeTakes(store, saved, { takes: 1, beats: [1], generate: fresh.generate, resume: collect });
  assert.equal(fresh.requests.length, 0, "the same job is collected, not paid for again");
  assert.equal(second.done, 1);
  assert.equal(totalCost(saved), 0.051, "counted once");
  assert.equal(saved.costs.filter((c) => c.maybeBilled).length, 0);
});

test("cheap demo settings: one take of one beat at 3 s 480p is one $0.015 clip", async () => {
  const { store, ad } = await plannedAd();
  const price = await priceTakes(store, ad, { takes: 1, beats: [1], duration: 3, resolution: "480p" });
  assert.deepEqual([price.clips, price.toPay, price.totalUsd], [1, 1, 0.015]);
});

test("the cut refuses unstarred beats and claims the page does not support, until a person keeps them", async () => {
  const { store, ad } = await plannedAd();
  await assert.rejects(cutAd(store, ad, { silent: true, render: async () => planCut({ beats: [], card: { image: "" } }) }), /Star a take for beat 1, 2, 3/);
  ad.beats.forEach((b) => (b.starred = 1));
  ad.script.claims.push({ text: "Award-winning", quote: "award", supported: false });
  await assert.rejects(cutAd(store, ad, { silent: true }), /claims the page does not support: "Award-winning"/);
  acceptClaim(ad, 4);
  assert.equal(ad.script.claims[3]!.accepted, true);
  assert.throws(() => acceptClaim(ad, 9), /No claim 9/);
});

// Timing and the ffmpeg command

test("timing: beats follow their lines, the card fills to 15 s, long lines run over and say so", () => {
  const voiced = planCut({
    beats: [1, 2, 3].map(() => ({ clip: "c.mp4", clipSeconds: 5.06, voice: { file: "v.mp3", seconds: 2 } })),
    card: { image: "card.png", voice: { file: "v.mp3", seconds: 1.5 } },
  });
  assert.deepEqual(voiced.segments.slice(0, 3).map((s) => s.seconds), [2.6, 2.6, 2.6]);
  assert.equal(voiced.seconds, 15);
  assert.equal(voiced.segments[3]!.seconds, 7.2);
  assert.equal(voiced.over, 0);

  const long = planCut({ beats: [{ clip: "c", clipSeconds: 5.06, voice: { file: "v", seconds: 6 } }, { clip: "c", clipSeconds: 5.06, voice: { file: "v", seconds: 6 } }], card: { image: "c", voice: { file: "v", seconds: 3 } } });
  assert.equal(long.segments[0]!.hold, 1.54);
  assert.ok(long.over > 0);

  const silent = planCut({ beats: [{ clip: "c", clipSeconds: 3.06 }, { clip: "c", clipSeconds: 5.06 }], card: { image: "c" } });
  assert.deepEqual(silent.segments.map((s) => s.seconds), [3.06, 3.5, 8.44]);
  assert.throws(() => planCut({ beats: [], card: { image: "c" } }), /Star a take/);
});

test("ffmpeg command: holds short clips, places each line, ducks the music under the voice", () => {
  const input = {
    beats: [{ clip: "a.mp4", clipSeconds: 3.06, voice: { file: "v1.mp3", seconds: 3 } }],
    card: { image: "card.png", voice: { file: "v2.mp3", seconds: 1 } },
    music: "m.mp3",
  };
  const plan = planCut(input);
  const args = cutArgs(input, plan, "out.mp4");
  const graph = args[args.indexOf("-filter_complex") + 1]!;
  assert.match(graph, /tpad=stop_mode=clone:stop_duration=0\.54/);
  assert.match(graph, /adelay=200\|200/);
  assert.match(graph, /adelay=3800\|3800/);
  assert.match(graph, /sidechaincompress/);
  assert.match(graph, /concat=n=2:v=1:a=0/);
  assert.equal(args.at(-1), "out.mp4");
  const silent = cutArgs({ beats: [{ clip: "a.mp4", clipSeconds: 3.06 }], card: { image: "card.png" } }, planCut({ beats: [{ clip: "a.mp4", clipSeconds: 3.06 }], card: { image: "card.png" } }), "o.mp4");
  assert.ok(!silent.includes("-c:a"));
});

test("the closing card is 1280x720 with the name wrapped", async () => {
  assert.deepEqual(wrapName("The quite remarkably long Tidepool table lamp in sea glass"), ["The quite remarkably", "long Tidepool table", "lamp in sea glass"]);
  const png = await closingCard(new Uint8Array(await photo("#f2efe8")), "Tidepool lamp", "$148.00");
  const meta = await sharp(png).metadata();
  assert.deepEqual([meta.width, meta.height], [1280, 720]);
});

test("a real cut with ffmpeg: takes, voice and music become one 15 s 1280x720 MP4 with sound", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const { store, ad } = await plannedAd();
  const dir = store.dir(ad.id);
  const clip = join(dir, "stand-in.mp4");
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=832x480:rate=16", "-frames:v", "49", "-pix_fmt", "yuv420p", clip]);
  await makeTakes(store, ad, { takes: 1, generate: fakeGenerate(new Uint8Array(await readFile(clip))).generate });
  ad.beats.forEach((b) => star(ad, ad.beats.indexOf(b) + 1, 1));

  const tone = async (seconds: number) => {
    const f = join(await temp(), "tone.mp3");
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`, f]);
    return new Uint8Array(await readFile(f));
  };
  const line = await tone(1.6);
  let spoken = 0;
  await makeVoice(store, ad, {
    speak: async () => {
      spoken++;
      return { value: { audio: line, ext: "mp3" }, model: "test/speech", costUsd: 0.01, costIsEstimate: true, wallTimeMs: 1 };
    },
  });
  assert.equal(spoken, 4);
  const track = await tone(30);
  await makeMusicTrack(store, ad, { compose: async () => ({ value: { audio: track, ext: "mp3", text: "" }, model: "test/music", costUsd: 0.04, costIsEstimate: false, wallTimeMs: 1 }) });
  assert.equal(await makeVoice(store, ad, { speak: async () => assert.fail("should reuse the lines") }), 0);
  assert.equal(await makeMusicTrack(store, ad, { compose: async () => assert.fail("should reuse the music") }), false);

  const plan = await cutAd(store, ad);
  assert.equal(plan.seconds, 15);
  const out = join(dir, "ad.mp4");
  assert.ok(Math.abs((await mediaSeconds(out)) - 15) < 0.15);
  const streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "csv=p=0", out]).toString();
  assert.match(streams, /video,1280,720/);
  assert.match(streams, /audio/);
  assert.ok(existsSync(join(dir, "card.png")));
  assert.equal((await store.load(ad.id)).cut!.silent, false);
});

test("a silent draft cuts without voice or music", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const { store, ad } = await plannedAd();
  const clip = join(store.dir(ad.id), "stand-in.mp4");
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=832x480:rate=16", "-frames:v", "49", "-pix_fmt", "yuv420p", clip]);
  await makeTakes(store, ad, { takes: 1, generate: fakeGenerate(new Uint8Array(await readFile(clip))).generate });
  ad.beats.forEach((_, i) => star(ad, i + 1, 1));
  const plan = await renderCut(
    { beats: [{ clip, clipSeconds: await mediaSeconds(clip) }], card: { image: join(store.dir(ad.id), "shots/b1.jpg") } },
    join(store.dir(ad.id), "draft.mp4"),
  );
  assert.equal(plan.seconds, 15);
  const cut = await cutAd(store, ad, { silent: true });
  assert.equal(cut.seconds, 15);
});

// The review page's server

test("review server: stars a take, keeps a claim, serves media but never ad.json, refuses other sites", async () => {
  const { store, ad } = await plannedAd();
  await makeTakes(store, ad, { takes: 2, generate: fakeGenerate().generate });
  const { server } = createApp({ root: store.root, publicDir: join(process.cwd(), "public") });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const list = await (await fetch(`${base}/api/ads`)).json();
    assert.equal(list.ads[0].id, ad.id);
    const starred: Ad = await (await fetch(`${base}/api/ads/${ad.id}/star`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ beat: 1, take: 2 }) })).json();
    assert.equal(starred.beats[0]!.starred, 2);
    const badStar = await fetch(`${base}/api/ads/${ad.id}/star`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ beat: 1, take: 7 }) });
    assert.equal(badStar.status, 400);
    assert.equal((await fetch(`${base}/ads/${ad.id}/ad.json`)).status, 404);
    assert.equal((await fetch(`${base}/ads/${ad.id}/takes/jobs.json`)).status, 404);
    assert.equal((await fetch(`${base}/ads/${ad.id}/shots/b1.jpg`)).status, 200);
    const foreign = await fetch(`${base}/api/ads/${ad.id}/star`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: "{}" });
    assert.equal(foreign.status, 403);
    const form = await fetch(`${base}/api/ads/${ad.id}/star`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
    assert.equal(form.status, 403);
  } finally {
    server.close();
  }
});

test("the sample product file reads, and its image path points into samples/", async () => {
  const p = await readProduct("samples/tidepool-lamp/product.json");
  assert.equal(p.price, "$148.00");
  assert.ok(p.images[0]!.endsWith("samples/tidepool-lamp/lamp.png"));
});

test("takes change the clip hash only when set, so earlier ledgers keep their hashes", async () => {
  const { clipHash } = await import("../src/app/clips.ts");
  const base = { image: new Uint8Array([1, 2, 3]), prompt: "p", duration: 5 as const, resolution: "720p" as const };
  assert.equal(clipHash(base), clipHash({ ...base, take: undefined }));
  assert.notEqual(clipHash({ ...base, take: 1 }), clipHash({ ...base, take: 2 }));
  assert.notEqual(clipHash(base), clipHash({ ...base, take: 1 }));
});


test("a script parse failure retains its cost and can be rewritten", async () => {
  const dir = await temp();
  const input = await productFile(dir);
  const store = new AdStore(join(dir, "ads"));
  const bad = fakeChat({ beats: [], closing: "" });
  await assert.rejects(planAd(store, input, { name: "recovery", chat: bad.chat }));
  const broken = await store.load("recovery");
  assert.equal(broken.script, undefined);
  const before = broken.costs.length;
  const good = fakeChat();
  const { ad } = await planAd(store, input, { name: "recovery", rewrite: true, chat: good.chat });
  assert.equal(good.calls(), 1);
  assert.equal(ad.script.beats.length, 3);
  assert.equal(ad.costs.length, before + 1);
});
