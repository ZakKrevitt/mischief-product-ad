# mischief-product-ad

A product page in, a 15 second ad out. A chat model writes a short script from the page and lists every claim it makes, and the kit checks each claim against the page. [tbc/mischief-1](https://openrouter.ai/tbc/mischief-1) makes three takes of each shot, you star the one where the product looks right, and a voice, a music clip and ffmpeg do the rest. The price and name on the closing card are real text, never generated. All on OpenRouter, 50 to 70 cents an ad.

| The product photo (made up) | One take: the script's first camera move |
| --- | --- |
| ![A made-up glass pebble lamp](docs/product.jpg) | ![The lamp on a 16:9 frame with a slow camera move](docs/take.gif) |

## Copy for AI

```text
Build a "product to ad" tool in this project on OpenRouter: the user gives a product page URL
from their own store (or a product .json file), and gets a 15 s 16:9 ad with voiceover and music.
Use https://github.com/ZakKrevitt/mischief-product-ad as the reference implementation,
especially src/mischief.ts (copy it in as-is), src/app/clips.ts (the paid-job ledger, with
takes), src/app/product.ts, src/app/script.ts (claims checked against the page),
src/app/openrouter.ts (script, speech, music), src/app/cut.ts and AGENTS.md.
Steps, each its own command, each paid at most once for the same inputs:
1. plan: read title, description, price and images (Shopify /products/<handle>.json, or the
   page's schema.org Product JSON-LD). A chat model writes 3 or 4 beats (voice line, shot,
   camera motion) and a closing line, at most 36 words, and lists every factual claim with the
   exact words from the page that support it. Check those quotes against the page text in code;
   block the cut while a claim is not found, until a person keeps it after checking.
2. Shots: the store's own photo on a 16:9 frame by default. Optionally a generated lifestyle
   still per beat with the real photo as an input image; image models redraw products, so show
   each still beside the photo.
3. takes: 3 mischief takes per beat at 5 s 720p (different takes of the same inputs are
   different paid clips, so put the take number in the cache key). The motion prompt names a
   camera or light move only and ends with: "the product keeps its exact shape, colour, label
   and proportions; nothing is added or removed". The user stars one take per beat after
   checking it against the photo; the starred take is used as is.
4. voice: one speech call per line (POST /api/v1/audio/speech). music: one 30 s Lyria clip.
5. cut with ffmpeg: each beat as long as its line plus a breath, holding the clip's last frame
   if needed; a closing card with the photo, name and price as real text; the card stretched
   to reach 15 s; the music ducked under the voice with sidechaincompress.
Before writing code, check the current model ids, parameters and prices (GET /api/v1/models,
/api/v1/audio/speech/models, /api/v1/videos/models); do not trust ids from memory.
Lyria (google/lyria-3-clip-preview): /api/v1/chat/completions with stream: true, modalities
["text","audio"], audio {"format":"pcm16"}; base64 audio in choices[0].delta.audio.data, decode
each chunk on its own; name the container from its magic bytes (it came back as MP3), and wrap
headerless PCM as 48 kHz stereo WAV. $0.04 per clip.
mischief limits: image to video only, every clip needs a start image AND a prompt. 16:9 only,
3 or 5 s, 480p (832x480) or 720p (1280x720), 16 fps, no audio, seed not repeatable. The API is
async: POST /api/v1/videos, poll the polling_url until completed, then download
/api/v1/videos/{id}/content?index=0 within 24 hours.
Read the key from OPENROUTER_API_KEY in .env and never hardcode it. Run at most 3 video jobs at
once and stop a batch when createBatchGuard says so. Save each job id as soon as the submit is
accepted, and cache every paid output by a hash of its inputs. Show the cost and wall time of
every call and the total. Never retry a paid submit automatically.
```

## Quickstart

Needs Node 20.12 or newer, and ffmpeg (for timing the lines and the cut).

```bash
git clone https://github.com/ZakKrevitt/mischief-product-ad && cd mischief-product-ad
npm install
cp .env.example .env                        # then paste your key from openrouter.ai/settings/keys
npm run make-still                          # the sample lamp photo: already in the repo, so free (about $0.14 for a new one)
npm run ad -- plan samples/tidepool-lamp/product.json
npm run ad -- takes tidepool-lamp --dry-run # free: the price of the takes
npm run ad -- takes tidepool-lamp           # 3 takes per beat, 5 s at 720p, about $0.45 for 3 beats
npm run dev                                 # http://localhost:5176: star a take per beat
npm run ad -- voice tidepool-lamp
npm run ad -- music tidepool-lamp
npm run ad -- cut tidepool-lamp             # ads/tidepool-lamp/ad.mp4
```

With your own store, `plan` takes the product page URL instead: `npm run ad -- plan https://your-store.com/products/your-product`.

## The steps

| Command | What it does | Cost |
| --- | --- | --- |
| `plan <URL or .json>` | Reads the product, writes 3 or 4 beats and a closing line, checks the claims | about $0.002 |
| `stills <ad>` | Optional: a lifestyle still per beat, with the real photo as input | about $0.14 each |
| `takes <ad>` | 3 mischief takes per beat, 5 s at 720p (`--dry-run` prices it) | $0.05 a take |
| `star <ad> <beat> <take>` | Picks a take (or click it on the review page) | free |
| `accept <ad> <claim>` | Keeps a claim you checked yourself | free |
| `voice <ad>` | One speech call per line, elevenlabs/eleven-v4-turbo | a few cents |
| `music <ad>` | One 30 s Lyria clip, ducked under the voice | $0.04 |
| `cut <ad>` | The 15 s MP4 (`--silent` for a draft without voice or music) | free |
| `show <ad>` | Script, claims, takes, stars and what was paid | free |

Every step reuses what exists: run it again and it pays only for what changed. Each paid call prints what it cost and how long it took, and the running total for the ad.

### Claims

The script model must list every fact the voice states, each with the exact words from the page that back it. The kit then looks for those words in the page text. A claim it cannot find is shown in orange on the review page, and the cut refuses to run until you rewrite the script (`plan --rewrite`) or keep the claim after checking the page yourself.

### Takes and stars

A motion model can bend a product, change a label or recolour it. Three takes per beat give you a choice; the review page puts the start frame beside them. Star the one where the product matches the photo. The starred take is used as it is: mischief cannot remake a clip exactly, so a redo would be a new, unreviewed take.

## What it costs

| Ad | Cost |
| --- | --- |
| 3 beats, 3 takes each at 5 s 720p, voice, music (the default) | about $0.50 |
| 4 beats, 3 takes each | about $0.65 |
| Plus a lifestyle still per beat | about $0.14 each |
| A cheap test: 1 take per beat at 3 s 480p (`--takes 1 --duration 3 --resolution 480p`) | about $0.05 for 3 beats |

Prices from OpenRouter on 2026-12-01; check the current ones. The speech price is not listed in the models API, so voice lines are counted at an estimate (marked `~`) unless OpenRouter reports the cost.

## Watch out

- Ads must show the real product. Check every take against the photo before starring it.
- mischief drifts colour on products, even when the prompt asks it not to. In the sample take (a slow push in, 3 s), the lamp kept its shape and the order of its pebbles, but by the last frame the glow in the top two pebbles was gone, one pebble had shifted from green toward teal and the white one had turned cream. Check the last frame, not just the first.
- For products where colour must be exact (paint, fabric, cosmetics): the cut uses each take from its start, and a beat with a short voice line uses only its first 2 to 3 s, where the colour is still close to the photo. Keep those lines short, prefer gentle moves (slow push in, slight drift) over light sweeps and orbits, and make a few takes so you can star the one that holds. If none holds, use the product photo itself on the closing card and keep the moving shots for context.
- Use it only on your own products and photos, or ones you have the rights to.
- The speech call has not been tested by the kit authors (its request shape is from the OpenRouter docs). If it fails, the rest still works: `cut --silent` makes a draft without voice.
- The voice may run past 15 s if the lines are long. The cut says by how much rather than speeding the voice up.

## Layout

```text
src/mischief.ts        the shared client (copied unchanged from mischief-template)
src/app/clips.ts       runs clips with the paid-job ledger: resume, reuse, batch guard, takes
src/app/product.ts     reads a product from Shopify JSON, JSON-LD or a local .json
src/app/script.ts      the script prompt and the claim check
src/app/openrouter.ts  chat, speech and music calls
src/app/ad.ts          one ad folder: plan, stills, takes, stars, voice, music, cut
src/app/cut.ts         timing, the closing card and the ffmpeg command
src/app/canvas.ts      16:9 framing (from mischief-store)
src/app/stills.ts      image-model stills
src/app/server.ts      the review page's local API (no paid calls)
public/                the review page, no build step
scripts/               ad (every step), make-still, check-keys
samples/               the made-up sample product
test/                  offline tests: every model is faked
AGENTS.md              API facts, prices and rules for coding agents
PROMPT.md              the Copy for AI prompt
DESIGN.md              the review page's direction and states
```

`npm test` runs offline (nothing is fetched or billed). `npm run typecheck` checks types. `npm run check-keys` looks for API keys and runs before every push.

## License

MIT
