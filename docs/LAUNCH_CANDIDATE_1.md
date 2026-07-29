# LUMEN — Launch Candidate 1 (LC-1)

*Operational-readiness report. Goal of this milestone: make the **existing** implementation solid enough for daily real-world use so observations can drive the next iteration. No new features, no architectural changes, no constitutional work — the Identity Bible is frozen.*

**Date:** 2026-07-27 (revised — supersedes the 2026-07-26 pass)
**Branch:** `feature/lumen-companion-foundation`
**Live:** GitHub Pages (`…github.io/lumen/`) + Supabase project `apvslzcldlqzskawpzzk`
**Verdict:** ✅ **READY WITH LIMITATIONS** — see [Recommendation](#recommendation).

---

## Current Capabilities

What LUMEN can do today, verified this pass:

- **Bilingual AI conversation.** Type or talk; LUMEN replies, streamed sentence-by-sentence, correcting German gently. **German in replies is highlighted** (bold amber) so the learner can follow it while it's spoken; the highlight markers are stripped before speech.
- **Daily German Lesson** — one CEFR-ordered word/day: rich Claude-generated lesson (cached), auto-graded quiz, speaking practice, vocabulary notebook, spaced repetition.
- **Foundations deck** — a tabbed reference of the building blocks: **Alphabet** (letter names), **Numbers** (0–1000), **Calendar & time** (days/months/seasons), **Essentials** (greetings, question words, colours, survival phrases). Every item is tappable to hear it. *(Authored client-side — works offline.)*
- **Voice** — single German-native ElevenLabs voice with a browser-voice fallback; native + slow lesson playback; persistent server-side audio cache.
- **Companion avatar** — a stylized glowing 2D face driven by the six-state affect machine (`window.Lumen`, `avatar.js`): idle · listening · thinking · speaking · celebrating · encouraging. Mouth moves while speaking.
- **Mobile support** — tap-to-talk voice on iOS/Android; iPhone auto-send on speech-end; audio unlocked on first tap.
- **Installable PWA** with an offline app-shell; access gated by an approved-email allowlist (Stripe billing code present but disabled — `approved_users` is the access path); API keys stay server-side in the `lumen-chat` Edge Function.

## Offline Capabilities

With the network-first service worker, after **at least one successful online visit**, an **offline reopen** works. (This is offline *reopen*, **not** first-ever offline launch — see the caveat.) When there is **no connection**:

- ✅ **App reopens offline; UI stays usable.** The service worker serves the app shell (`index.html`, `avatar.js`, inline CSS/JS, icons, background) from its cache. **Caveat:** the one mandatory external script — `supabase-js` (jsDelivr CDN) — is **not** in the service-worker cache, so an offline boot *also* depends on the **browser's HTTP cache** holding it. jsDelivr sends immutable/long-lived cache headers, so in practice it is retained (verified present in the HTTP cache during this pass). Consequences: (a) a device that has **never** loaded LUMEN online cannot boot it offline; (b) if the browser evicts that CDN script, an offline reopen can fail. A future hardening would cache `supabase-js` in the service worker (deferred — offline is not required for LC-1 daily use).
- ✅ **Avatar** (2D face + states) keeps working.
- ✅ **Foundations deck** works fully — alphabet, numbers, calendar, essentials — with the **browser voice** for pronunciation.
- ✅ **Past chat history** (localStorage) is viewable.
- ✅ **Theme + local settings** persist.
- ✅ **Graceful degradation** — an **offline banner** appears, and trying to chat returns a friendly message pointing to Foundations/review rather than an error. Nothing crashes.

## Online Enhancements

Requires connectivity:

- AI conversation (Claude) and its live correction.
- **New** daily-lesson generation (first open of a new word; cached thereafter) and the quiz/notebook/progress (server-side).
- Natural **ElevenLabs** voice (offline falls back to the browser voice).
- Sign-in (Supabase magic-link / Google) and entitlement checks.

## Bugs Fixed (this pass)

- **No offline support → added.** `sw.js` did no caching; the app could not launch offline. Replaced with a **network-first app-shell cache** (fresh when online, launches when offline) + an **offline banner** + **offline-aware chat message**.
- **3D avatar rendered blank on-device and hid the 2D face** (a screenshot showed only the glow — no character). Disabled the 3D module and **restored the 2D face**; 3D code/model kept for when a real Ready Player Me model is available.
- **iPhone voice never auto-sent** — iOS Safari often never fires a `final` result, so dictated text sat unsent. Now buffered and **sent on speech-end**.
- **Mobile mic "microphone access is blocked" (×2)** — the auto-listen loop started recognition outside a user gesture, which phones reject. Switched mobile to **tap-to-talk** (starts inside the tap, triggers the permission prompt), de-spammed the message, added a one-time hint.
- *(Earlier this session, during first deploy: the Daily-Lesson + billing migrations weren't applied on the live DB — `lesson_curriculum` empty → 500 "no curriculum configured", and a missing `subscriptions` table crashed chat (surfaced as a CORS error). Both resolved by applying the migrations. Documented in the deploy notes.)*

## Files Changed (this pass)

- `sw.js` — network-first offline app-shell cache (rewrite).
- `index.html` — offline banner (markup + style), online/offline listener, offline-aware chat catch, mobile tap-to-talk + iPhone auto-send, German-highlight rendering, 2D-face restore (3D module commented out).
- `avatar.js` — `AvatarController.setProvider()` seam (from the avatar work).
- `avatar3d.js`, `models/RobotExpressive.glb` — 3D avatar (present but disabled).
- `docs/LAUNCH_CANDIDATE_1.md` — this report.

## Known Limitations (expect these)

- **Core AI features need a connection.** Offline gives Foundations + review, not live chat or new lessons — by nature (LUMEN is a cloud AI tutor).
- **Avatar is a placeholder 2D face**, not the realistic character (blocked on reaching readyplayer.me from the user's network; 3D engine is built and waiting for a model URL).
- **iOS voice is tap-to-talk, not always-on** — Apple limits continuous background speech recognition in Safari; can't fully match desktop hands-free.
- **Voice input needs the Web Speech API** (Chrome/Edge/Android/iOS-Safari); other browsers fall back to typing.
- **Memory is per-browser/device** (not synced across devices).
- **Lesson `ELEVENLABS_VOICE_ID`** must be set to the intended German voice on the live project; otherwise a wrong/fallback voice is used.
- Costs: Anthropic + ElevenLabs bill per use. Pronunciation scoring is transcript-based (approximate).

## Deferred Work (postponed on purpose)

- Realistic 3D character — needs a Ready Player Me `.glb` (swap `MODEL_URL` in `avatar3d.js`, re-enable the module tag).
- Full offline lessons/notebook (would require caching lesson content + a local progress store) — V2.
- Stripe go-live (billing code exists; `approved_users` covers testers now).
- Identity Bible §11–§19 and the landmark docs commit (Manifesto + Bible) — frozen for LC-1.
- Merge `feature/lumen-companion-foundation` → `main`.

## Independent Review (self-review as a second engineer)

- **Risks:** (1) The service worker now caches — network-first mitigates staleness, but a bad deploy could be cached; the `CACHE` version can be bumped to force-refresh. (2) The 3D module is only *commented out*, not deleted — re-enabling needs a working model or it regresses. (3) CDN dependency: `supabase-js` (jsDelivr) must load or the app won't boot.
- **Regressions checked:** desktop hands-free voice unchanged (tap-to-talk gated behind `IS_TOUCH`); German markers stripped before TTS (voice unaffected); offline banner hidden while online; `window.Lumen` + all six states still verified.
- **Technical debt:** `index.html` is large and monolithic (~2.6k lines); the disabled 3D path; per-browser memory. All acceptable for LC-1, flagged for V2.
- **Launch blockers:** none identified.

## Recommendation

**READY WITH LIMITATIONS.**

The app is live, boots cleanly with no console errors, the companion state machine and all six states work, chat/lessons/Foundations/voice all function online, mobile voice now works via tap-to-talk, and the experience degrades gracefully offline (launches, Foundations + review usable, clear messaging, no crashes). The limitations — cloud-dependent AI, placeholder avatar, tap-to-talk on iOS — are real but are constraints to observe, not blockers to daily use.
