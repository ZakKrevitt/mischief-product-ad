# AGENTS.md

Notes for coding agents working in this repo or building the same thing elsewhere.

## What this repo is

A command line (`npm run ad -- <step>`) that turns one product into a 15 s 16:9 ad on OpenRouter, and a local review page for starring takes and checking claims. The page makes no paid calls; every paid step is a command that can price itself first.

- `src/mischief.ts`: the shared client, copied unchanged from [mischief-template](https://github.com/ZakKrevitt/mischief-template). Change it there first, then copy it here.
- `src/app/clips.ts`: the paid-job ledger from mischief-motion-ab, plus an optional `take` number in the hash so several takes of the same inputs are separate clips. Without `take`, hashes are unchanged.
- `src/app/product.ts`: Shopify `/products/<handle>.json`, then schema.org Product JSON-LD, or a local `.json`.
- `src/app/script.ts`: the script prompt and `checkClaims`. `src/app/openrouter.ts`: chat, speech and music.
- `src/app/ad.ts`: the ad folder and every step. `src/app/cut.ts`: timing, closing card, ffmpeg.

## Models (checked 2026-12-01; check the current ones)

| Step | Model | How | Price |
| --- | --- | --- | --- |
| Script | anthropic/claude-haiku-5.5 | `/api/v1/chat/completions`, JSON in the answer | $0.10 / $0.50 per million tokens: about $0.002 |
| Lifestyle still (optional) | google/gemini-3-pro-image | chat completions, `modalities ["image","text"]`, `image_config.aspect_ratio "16:9"`, product photo as input | about $0.14 |
| Takes | tbc/mischief-1 | `/api/v1/videos`, async | $0.005/s at 480p, $0.01/s at 720p: $0.05 for 5 s 720p |
| Voice | elevenlabs/eleven-v4-turbo, voice `george` | `POST /api/v1/audio/speech`, `response_format "mp3"` | not listed by the API; counted at $0.01 a line unless reported |
| Music | google/lyria-3-clip-preview | chat completions, `stream: true`, `modalities ["text","audio"]`, `audio {"format":"pcm16"}` | $0.04 a clip (the models list says 0; the price is in the description) |

Tested by the kit authors: the still, mischief, Lyria (it returned MP3 although pcm16 was asked for). Listed but not tested: the speech call. If it fails, `cut --silent` still works.

## mischief, in short

- Every clip needs a start image (`first_frame`) and a prompt. A missing prompt is a free 400.
- 16:9 only: 480p is 832x480, 720p is 1280x720, 16 fps, 3 or 5 s (3.06 or 5.06 s of video), no audio, no `last_frame`. Non-16:9 input is center-cropped, which is why `canvas.ts` frames the photo first.
- The seed is not repeatable. That is why takes are made at the final settings and the starred take is used as it is.

## Not paying twice

- Takes: keyed by a hash of model, prompt, duration, resolution, start-image bytes and take number. `takes/jobs.json` gets each job id on the first `onUpdate`, before the first poll. A rerun reuses saved MP4s, resumes submitted jobs, and leaves failed ones alone unless `--retry-failed`. `createBatchGuard()`, at most 3 at once, no submit retries.
- Script: saved with a hash of model, system prompt and page text; `plan` again sends nothing unless `--rewrite`. Its cost is saved before the answer is checked, so a paid answer that fails the checks is still on record.
- Stills, voice lines and music: named by a hash of their inputs; a file that exists is reused.
- Every paid call is appended to `costs` in `ad.json` with model, cost (or estimate, flagged) and wall time.

## Claims

The script model lists each factual claim with a quote from the page. `checkClaims` normalizes case, spacing and punctuation and looks for the quote in the page text (title, description, details, Shopify options, meta description). Quotes under 3 characters never count. The cut is blocked while any claim is neither found nor kept by a person (`accept`). The model's own judgement is not trusted.

## The cut

- A beat lasts its line + 0.2 s lead + 0.4 s breath, at least 2 s; a clip shorter than that holds its last frame (`tpad`). The closing card gets its line plus a breath, at least 2.5 s, and is stretched to make 15 s. Long lines make the ad run over, and the cut reports by how much.
- Silent draft: each beat is its clip up to 3.5 s, then the card to 15 s.
- Music: trimmed to the ad, faded in and out, at half volume, ducked by `sidechaincompress` keyed on the voice.
- The closing card: the product photo whole on the left, name (wrapped, at most 3 lines) and price on the right, on the photo's dominant colour, ink chosen for contrast. Drawn with sharp from SVG.
- Output: 1280x720, 24 fps, H.264 CRF 20, AAC 160k, faststart.

## The local server

Listens on 127.0.0.1. Refuses other Host headers, other origins, and POSTs that are not JSON. Serves only `.jpg`, `.png` and `.mp4` from `ads/`, never `ad.json` or the ledger. Videos support range requests.

## Rules

- The key comes from `OPENROUTER_API_KEY` in `.env`. Never put it in the page or a file in the repo.
- Motion prompts are camera and light only and end with the keep-the-product sentence.
- The price and name on the card come from the page, as text. Never generate them in an image.
- Run `npm test` (offline: every model is faked; the cut tests run real ffmpeg on generated clips and tones) and `npm run typecheck` before pushing. `npm run check-keys` runs before every push.

## What surprised us

- Asking a model to "only use claims from the page" is not enough on its own; asking it to quote the page and checking the quote in code catches the inventions it does make.
- The keep-the-product sentence holds shape well but not colour. On the sample lamp (3 s push in at 480p), shape and order held while the inner glow faded and two pebbles shifted hue by the last frame. The cut takes each clip from its start, so short lines use the truest part; tell users to check the last frame of a take before starring it.
- Three takes cost three times one take, but a redo later costs the same and is just as unreviewed, so the takes are the cheaper way to get one good shot.
