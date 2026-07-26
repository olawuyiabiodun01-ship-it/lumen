# LUMEN — Launch Candidate 1 (LC-1)

*Operational readiness report. Goal of this milestone: make the **existing** implementation solid enough for daily use so real-world observations can drive the next design iteration. No new features, no architectural changes, no constitutional expansion. The Identity Bible is treated as frozen.*

**Date:** 2026-07-26
**Branch:** `feature/lumen-companion-foundation`
**Verdict:** ✅ **READY WITH LIMITATIONS** — see [Recommendation](#recommendation).

---

## Current Capabilities

What LUMEN can do today, verified this pass:

- **Hands-free bilingual conversation.** Tap to wake, then speak; LUMEN replies and resumes listening. Streamed sentence-by-sentence.
- **Gentle in-the-moment correction** with recurring-mistake pattern logging (`mistake_log`).
- **Single-voice ElevenLabs TTS** (one German-capable voice for both languages) with native + slow playback, a persistent audio cache, and a browser-voice fallback when ElevenLabs is unavailable.
- **Daily German Lesson** — one CEFR-ordered word per day: rich cached lesson (conjugation/grammar/examples/related/quiz), auto-graded quiz, speech-recognition speaking practice, vocabulary notebook, and spaced repetition (never mastered after one day; un-scored words resurface).
- **Companion architecture** (`window.Lumen`, in `avatar.js`): a six-state affect machine (idle · listening · thinking · speaking · celebrating · encouraging), an `AvatarController` public API, and provider-agnostic `AvatarProvider` / `LipSyncEngine` seams. The current avatar is the **placeholder glowing orb**, driven through the same state machine.
- **Installable PWA**, access-controlled by an approved-email allowlist; API keys stay server-side in the `lumen-chat` Edge Function.

## Runtime Verification (evidence)

| Check | Result |
| --- | --- |
| Page boots, no console errors | ✅ |
| `@supabase/supabase-js` (CDN) + `avatar.js` load | ✅ |
| `window.Lumen` exposes full API; `avatar` instantiated | ✅ |
| All 6 states transition and drive `#app[data-status]` | ✅ (idle→listening→thinking→speaking→celebrating→encouraging→idle) |
| Unknown state rejected by the machine | ✅ (`to('bogus') === false`) |
| Each state has a CSS animation **and** a caption label | ✅ |
| Login gate shown, app hidden pre-auth | ✅ |
| Lesson + notebook entry points present | ✅ |
| Referenced assets exist (`icon-192/512.png`, `lumen-bg.jpg`) | ✅ |
| `deno check` on `lumen-chat/index.ts` | ✅ clean |
| Deno unit tests (`lesson` + `tts_cache`) | ✅ 34/34 pass |

## Launch Readiness Checklist

| Item | Status | Notes |
| --- | :--: | --- |
| Startup | ✅ | Boots cleanly; login gate; avatar initialises to `idle`. |
| Shutdown | ✅ | Sign-out clears session; chat history persists per-browser by design. |
| Error handling | ✅ | Layered fallbacks: `avatar.js` fail → `setStatus` writes `data-status`; ElevenLabs fail → browser voice; chat error → friendly message; not-approved → clear 403 message. |
| Browser compatibility | ⚠ | Full in Chrome/Edge. Firefox/Safari lack the Web Speech API → **no voice input** (typing + playback still work). |
| Responsiveness | ✅ | Fluid layout with mobile `@media` rules; installable. Not exhaustively device-tested. |
| Asset loading | ✅ | All local assets present; `supabase-js` served from jsDelivr CDN. |
| Voice availability | ⚠ | Needs `ELEVENLABS_API_KEY` + network; otherwise falls back to the browser voice. |
| Fallback behaviour | ✅ | Verified at the avatar, TTS, and voice layers. |
| Offline behaviour | ⚠ | None by design — `sw.js` does no caching; LUMEN requires a live connection. Documented. |

## Bugs Fixed (this pass)

- **Broken reference:** `DEPLOY.md` pointed at `supabase/setup.sql`, which does not exist → corrected to `supabase/lumen-setup.sql`.
- **Broken reference:** `README.md` file tree + setup step referenced `setup.sql` → corrected to `lumen-setup.sql`.
- **Incomplete deploy docs (hidden manual fixes):** `DEPLOY.md` did not mention the `ELEVENLABS_API_KEY` secret or the `supabase/migrations/` files → a fresh deploy would silently have no voice and no lessons. Both added.

*No code defects were found. The audit found the running application and the Edge Function clean; changes were limited to documentation accuracy.*

## Known Limitations (intentionally incomplete)

- The avatar is a **placeholder orb**, not a designed character (Phase 2 / future Visual Design Bible).
- `celebrating` / `encouraging` states are implemented end-to-end but **not yet triggered** by app logic (e.g. quiz success) — they are ready seams, not wired behaviours.
- Voice input is Chrome/Edge only; memory is per-browser (not synced); mic on speakers can echo LUMEN's own voice.
- First open of each new word incurs a few seconds of Claude generation latency (cached thereafter).

## Deferred Work (postponed on purpose)

- Phase 2: design and implement LUMEN's real character (the Visual Design Bible).
- Wire `celebrate()` / `encourage()` into lesson quiz/speaking outcomes.
- Align user-facing docs with the Identity Bible (README refers to LUMEN as "she/her"; §07 mandates no gender). Deliberately not changed here — copy/brand decision, not an operational defect.
- Refresh README's feature list to include the Daily Lesson and companion architecture.
- Decide whether to track `deno.lock`.
- Commit the Manifesto + Identity Bible together once the Bible is complete (currently intentionally uncommitted).

## Remaining Risks

- **Operational, not code:** the lesson feature and voice require the **live** Supabase project to have the `migrations/` applied, `lumen-chat` deployed, and both secrets set. Chat works regardless; lessons/voice degrade or error if that setup is incomplete on the target instance. Confirm on the deployed instance before relying on those daily.
- **CDN dependency:** `supabase-js` loads from jsDelivr; if that host is blocked, the app will not boot.
- **Cost:** Anthropic and ElevenLabs bill per use.
- **Pronunciation scoring is transcript-based** (Web Speech API similarity), so it is an approximate signal, not phoneme-accurate.

## Recommendation

**READY WITH LIMITATIONS.**

The application boots cleanly with no console errors, the companion state machine and all six affect states are fully functional, the Edge Function type-checks and passes 34/34 unit tests, every referenced asset exists, error handling degrades gracefully at every layer, and the login gate behaves correctly. No code defects were found; the only fixes needed were documentation-accuracy corrections.

The limitations are real but do not block daily use: voice input is best in Chrome/Edge, and the lesson/voice features depend on the live backend being fully provisioned (migrations + secrets). None of these prevent Abiodun from using LUMEN every day to gather observations — they are constraints to work within, not blockers.
