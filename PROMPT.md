# Copy for AI

Paste this into your coding agent.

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
