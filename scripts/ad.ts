/**
 * Product to ad, one step at a time. Each paid step prints what it cost and how long it took;
 * running a step again reuses what exists and pays only for what is new.
 *
 *   npm run ad -- plan <product URL or .json> [--name "Lamp"] [--rewrite]   script + claims (about $0.002)
 *   npm run ad -- stills <ad> [--beats 1,2]                                 optional lifestyle stills (about $0.14 each)
 *   npm run ad -- photo <ad> <beat> [photo number]                          back to a product photo for a beat (free)
 *   npm run ad -- takes <ad> [--takes 3] [--duration 5] [--resolution 720p] [--beats 1,2] [--dry-run] [--retry-failed]
 *   npm run ad -- star <ad> <beat> <take>                                   or star them on the review page (npm run dev)
 *   npm run ad -- accept <ad> <claim>                                       keep a claim you checked against the page
 *   npm run ad -- voice <ad> [--voice george]                               one speech call per line (untested model, see AGENTS.md)
 *   npm run ad -- music <ad> [--prompt "..."]                               one Lyria clip, $0.04
 *   npm run ad -- cut <ad> [--silent]                                       ads/<ad>/ad.mp4 with ffmpeg (free)
 *   npm run ad -- show <ad>                                                 the script, claims, takes, stars and costs
 */

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { DURATIONS, RESOLUTIONS, type Duration, type Resolution } from "../src/mischief.ts";
import {
  acceptClaim, AdStore, cutAd, makeLifestyle, makeMusicTrack, makeTakes, makeVoice, planAd, priceTakes, star, totalCost, usePhoto, voiceWords, type Ad,
} from "../src/app/ad.ts";
import { formatTotals } from "../src/app/clips.ts";
import { hasFfmpeg } from "../src/app/cut.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    rewrite: { type: "boolean", default: false },
    beats: { type: "string" },
    takes: { type: "string", default: "3" },
    duration: { type: "string", default: "5" },
    resolution: { type: "string", default: "720p" },
    "dry-run": { type: "boolean", default: false },
    "retry-failed": { type: "boolean", default: false },
    voice: { type: "string" },
    prompt: { type: "string" },
    silent: { type: "boolean", default: false },
  },
});

const fail = (m: string): never => {
  console.error(m);
  process.exit(1);
};
// A step that stops with an error prints its message, not a stack trace.
process.on("uncaughtException", (e) => fail(e instanceof Error ? e.message : String(e)));
const [command, ...args] = positionals;
const store = new AdStore("ads");
const money = (n: number, est = false) => `${est ? "~" : ""}$${n.toFixed(4)}`;
const needKey = () => process.env.OPENROUTER_API_KEY || fail("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.");
const load = async (): Promise<Ad> => (args[0] ? store.load(args[0]) : fail(`Usage: npm run ad -- ${command} <ad>`));
const beatList = () => values.beats?.split(",").map((s) => Number(s.trim())).filter((n) => n > 0);
const costLine = (ad: Ad, from: number) => {
  for (const c of ad.costs.slice(from)) console.log(`  ${c.maybeBilled ? "may have paid" : "paid"} ${c.step}: ${money(c.costUsd, c.costIsEstimate)}, ${(c.wallTimeMs / 1000).toFixed(1)} s (${c.model})`);
  console.log(`This ad so far: $${totalCost(ad).toFixed(3)}`);
};

function show(ad: Ad) {
  console.log(`${ad.id}: ${ad.product.title}${ad.product.price ? `, ${ad.product.price}` : ""} (${ad.product.source})`);
  console.log(`Script (${voiceWords(ad.script)} words, ${ad.script.model}):`);
  ad.beats.forEach((b, i) => {
    console.log(`  ${i + 1}. "${b.voice}"`);
    console.log(`     shot: ${b.shot}`);
    console.log(`     motion: ${b.motion}   from ${b.source}`);
    for (const t of b.takes) console.log(`     ${b.starred === t.take ? "*" : " "} take ${t.take}: ${t.status}${t.file ? ` ${t.file}` : ""}${t.error ? ` (${t.error})` : ""}`);
  });
  console.log(`  closing: "${ad.script.closing}"`);
  if (ad.script.claims.length) {
    console.log("Claims (each must be on the page):");
    ad.script.claims.forEach((c, i) => console.log(`  ${i + 1}. ${c.supported ? "on the page " : c.accepted ? "accepted    " : "NOT FOUND   "} ${c.text}  <- "${c.quote}"`));
  } else console.log("Claims: none.");
  if (ad.cut) console.log(`Cut: ads/${ad.id}/${ad.cut.file}, ${ad.cut.seconds.toFixed(1)} s${ad.cut.silent ? ", silent draft" : ""}`);
  const maybe = ad.costs.filter((c) => c.maybeBilled).reduce((a, c) => a + c.costUsd, 0);
  console.log(`Paid so far: $${totalCost(ad).toFixed(3)}${maybe ? ` (including up to $${maybe.toFixed(3)} for failed takes that may have been billed: check https://openrouter.ai/activity)` : ""}`);
}

switch (command) {
  case "plan": {
    if (!args[0]) fail("Usage: npm run ad -- plan <product URL or .json file> [--name ...]");
    const before = Date.now();
    const { ad, scriptCached } = await planAd(store, args[0]!, { name: values.name, rewrite: values.rewrite }).catch((e) => {
      if (/OPENROUTER_API_KEY/.test(e.message)) fail(`${e.message} (plan writes the script with a chat model.)`);
      throw e;
    });
    show(ad);
    console.log(scriptCached ? "Script reused: nothing was sent. Pass --rewrite for a new one." : `Script written in ${((Date.now() - before) / 1000).toFixed(1)} s.`);
    const bad = ad.script.claims.filter((c) => !c.supported && !c.accepted);
    if (bad.length) console.log(`${bad.length} claim(s) not found on the page. The cut is blocked until you rewrite or accept them.`);
    console.log(`Next: npm run ad -- takes ${ad.id} --dry-run`);
    break;
  }
  case "stills": {
    needKey();
    const ad = await load();
    const n = ad.costs.length;
    await makeLifestyle(store, ad, { beats: beatList() });
    costLine(ad, n);
    console.log("Compare each still in ads/<ad>/stills with the product photo before making takes. Image models redraw products.");
    break;
  }
  case "photo": {
    const ad = await load();
    await usePhoto(store, ad, Number(args[1]), Number(args[2] ?? 1));
    console.log(`Beat ${args[1]} starts from ${ad.beats[Number(args[1]) - 1]!.source} again.`);
    break;
  }
  case "takes": {
    const ad = await load();
    const duration = Number(values.duration) as Duration;
    const resolution = values.resolution as Resolution;
    if (!DURATIONS.includes(duration)) fail(`--duration must be ${DURATIONS.join(" or ")}.`);
    if (!RESOLUTIONS.includes(resolution)) fail(`--resolution must be ${RESOLUTIONS.join(" or ")}.`);
    const opts = { takes: Number(values.takes), duration, resolution, beats: beatList(), retryFailed: values["retry-failed"] };
    const price = await priceTakes(store, ad, opts);
    console.log(`${price.clips} takes (${opts.takes} per beat, ${duration} s at ${resolution}): ${price.toPay} to pay for, ${price.cached} already made or submitted, about $${price.totalUsd.toFixed(3)}`);
    if (values["dry-run"]) break;
    needKey();
    const totals = await makeTakes(store, ad, {
      ...opts,
      onUpdate: () => {},
    });
    for (const b of ad.beats) for (const t of b.takes) if (t.status === "failed" || t.status === "skipped") console.log(`  ${t.status} ${t.key}: ${t.error}`);
    console.log(formatTotals(totals));
    console.log(`Look at every take against the product photo, then star one per beat: npm run dev, or npm run ad -- star ${ad.id} <beat> <take>`);
    if (totals.failed) process.exitCode = 1;
    break;
  }
  case "star": {
    const ad = await load();
    star(ad, Number(args[1]), Number(args[2]));
    await store.save(ad);
    console.log(`Beat ${args[1]}: take ${args[2]} starred.`);
    break;
  }
  case "accept": {
    const ad = await load();
    acceptClaim(ad, Number(args[1]));
    await store.save(ad);
    console.log(`Claim ${args[1]} kept: "${ad.script.claims[Number(args[1]) - 1]!.text}". You checked it against the page.`);
    break;
  }
  case "voice": {
    needKey();
    if (!(await hasFfmpeg())) fail("ffprobe is needed to time the lines. Install ffmpeg.");
    const ad = await load();
    const n = ad.costs.length;
    const paid = await makeVoice(store, ad, { voice: values.voice });
    console.log(`${paid} line(s) spoken, ${ad.voice!.lines.length - paid} reused.`);
    for (const l of ad.voice!.lines) console.log(`  ${l.seconds.toFixed(2)} s  "${l.text}"`);
    costLine(ad, n);
    break;
  }
  case "music": {
    needKey();
    const ad = await load();
    const n = ad.costs.length;
    const made = await makeMusicTrack(store, ad, { prompt: values.prompt });
    console.log(made ? `saved ads/${ad.id}/${ad.music!.file}` : `Music reused: ads/${ad.id}/${ad.music!.file}. Nothing was sent.`);
    costLine(ad, n);
    break;
  }
  case "cut": {
    if (!(await hasFfmpeg())) fail("The cut needs ffmpeg and ffprobe. Install ffmpeg.");
    const ad = await load();
    const plan = await cutAd(store, ad, { silent: values.silent || undefined });
    console.log(`saved ads/${ad.id}/ad.mp4: ${plan.seconds.toFixed(1)} s${ad.cut!.silent ? ", silent draft (no voice or music)" : ""}`);
    if (plan.over > 0) console.log(`The voiceover runs ${plan.over.toFixed(1)} s past 15 s. Shorten a line (plan --rewrite) if the ad must be 15 s.`);
    console.log(`Paid for this ad in all: $${totalCost(ad).toFixed(3)} (the cut itself is free).`);
    break;
  }
  case "show": {
    show(await load());
    break;
  }
  default:
    fail("Commands: plan, stills, photo, takes, star, accept, voice, music, cut, show. See the top of scripts/ad.ts.");
}
