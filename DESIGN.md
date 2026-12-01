# Design

One page in `public/`, no build step: the review page.

## Direction

A darkroom light table: charcoal ground so the takes read true, warm off-white ink, sea-glass for the starred take and focus, a soft orange only for a claim that is not on the page. Intensity: restrained. The takes are the loud thing. System UI sans in two weights, tabular figures, 4 px corners, no italic.

## Tokens

| Token | Value | Use |
| --- | --- | --- |
| `--ground` / `--sheet` / `--well` | #17191c / #202327 / #2a2e33 | page / the next-step box and buttons / media placeholder |
| `--line` | #363b41 | rules between beats, borders |
| `--ink` / `--ink-2` | #ecebe6 / #a7aaa9 | text / secondary text |
| `--glass` | #7fcfc1 | the starred take's border and radio, focus, "on the page", commands |
| `--warn` | #f0a37c | "not found on the page", a failed take |

## Screen: review (`/?ad=<id>`)

- Visitor mode: Operate.
- Goal: pick one good take per beat and make sure every claim is backed by the page.
- Primary action: starring a take (a radio under each take). There is no paid button: the next paid step is shown as a command at the top.
- Order: the product (photo, name, price, source) and its claims on the left; on the right the next step, then each beat (line, motion, start frame, takes), the closing line, and the cut.
- States: no ads (the command to make one), load error (the message), no takes (the next step says to price and make them), a take still running or failed (dimmed frame, status or error), unsupported claim (orange, with "I checked the page: keep it"), all starred (the voice, music and cut commands, or a silent draft), cut made (the video, its length, silent or not).
- Several ads: a picker in the header, shown only when there is more than one.
- Phones: one column; the product photo shrinks beside its name; takes in two columns.
