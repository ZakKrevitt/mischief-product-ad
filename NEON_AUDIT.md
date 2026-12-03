# Neon audit fixes, 2 December 2026

These fixes preserve the committed demo media and existing saved outputs. No paid provider calls were made during verification.

| Finding | Frequency (1–10) | Impact (1–10) | Score | Finding addressed |
| --- | --- | --- | --- | --- |
| 90 | 5 | 8 | 40 | resume() drops the job id when its initial GET /api/v1/videos/{id} fails, causing clips.ts to orphan the paid job in jobs.json |
| 91 | 4 | 6 | 24 | planAd crashes on existing.script.hash if a previous first-time plan saved a cost record before parseScript threw |

Verification: 66 offline tests passed; TypeScript typecheck passed. Tests use local fixtures or mocked provider responses. Existing demo artifacts are unchanged.
