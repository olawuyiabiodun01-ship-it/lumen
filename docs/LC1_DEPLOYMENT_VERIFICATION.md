# LUMEN — LC-1 Deployment Verification

*Independent, read-only verification of the **deployed** application against the claims in `docs/LAUNCH_CANDIDATE_1.md`. No features added; no code changed. The only file edits were documentation corrections where the deployment contradicted a claim.*

**Deployed URL tested:** `https://olawuyiabiodun01-ship-it.github.io/lumen/`
**Commit under verification:** `1f8cf50` (verified by LC-1 markers in the served files, see below)
**Date:** 2026-07-27
**Verification environment:** Claude in-app browser — **Chromium (Electron 42 / Chrome 148), Windows, desktop** and **mobile-width (375×812) emulation**. No physical phone, no Safari/iOS, no real touch device.

---

## 1. Deployment confirmation — VERIFIED

Fetched the live `index.html` and `sw.js` (cache-busted) and confirmed LC-1 content is served:

| Marker | Result |
| --- | :--: |
| `index.html` has offline banner (`id="offlineBanner"`) | ✅ |
| `index.html` has tap-to-talk code | ✅ |
| `index.html` has German-highlight renderer (`renderDe`) | ✅ |
| `index.html` has the 3D-disabled comment | ✅ |
| `sw.js` is the network-first cache (`CACHE = 'lumen-shell-v1'`) | ✅ |
| Service worker registered | ✅ (1 registration) |
| Service worker controlling the page | ✅ |
| Cache `lumen-shell-v1` populated | ✅ 7 shell entries |

No previous release is being mistaken for LC-1.

## 2. Fresh-user test — VERIFIED

Cleared all site data (`unregister()` all SWs, deleted all caches, `localStorage.clear()`), then reloaded cold:

- App boots: `window.Lumen` defined ⇒ the main script ran end-to-end (so `supabase-js` loaded and nothing threw). ✅
- Service worker **re-registered** and is controlling; cache **rebuilt** to 7 entries. ✅
- Login gate shown, `#app` hidden pre-auth. ✅
- **No blocking console errors** on the fresh live boot. ✅
- Navigation entry points present: `lessonBtn`, `foundationsBtn`, `notebookBtn`, `micBtn`, `loginScreen`. ✅
- **Not exercised end-to-end** (requires the owner's login; not done to avoid using the account / spending API): authenticated chat, lesson generation, notebook, ElevenLabs voice playback. Entry points and error-free boot verified; full authenticated behavior is **UNVERIFIED here**.

## 3. Offline reopen — PARTIALLY VERIFIED (preconditions verified; true network-off not executable here)

This environment has **no network-disable control**, so a real network-off cold-reopen could not be executed. All preconditions were verified instead:

- App shell cached in `lumen-shell-v1`: `/lumen/`, `index.html`, `avatar.js`, `manifest.json`, `icon-192.png`, `icon-512.png`, `lumen-bg.jpg` (+ `sw.js`). ✅
- `supabase-js` (jsDelivr, cross-origin) is **NOT** in the SW cache — but **IS** present in the browser **HTTP cache** (`fetch(..., {cache:'force-cache'})` returned OK). ✅ So an offline reopen would find it.
- Offline **banner** appears on the `offline` event and hides on `online` — verified live. ✅
- Chat failure path is offline-aware (points to Foundations/review, skips TTS) — verified in the served code. ✅
- **Assets available offline (reopen):** the 7 shell entries above (from the SW) + `supabase-js` (from the browser HTTP cache). Foundations data, avatar, theme, and chat history are all in the shell/localStorage, so they work.
- **Not testable here:** the literal "disable network → reopen → hard-refresh" sequence and confirmation of "no blank screen / no request loop / no unhandled rejection" under a true network-off condition.

## 4. Online recovery — PARTIALLY VERIFIED

- Banner disappears on `online` — verified live. ✅
- The SW persists across the online→offline→online cycle (single registration, `clients.claim()`), so no reinstall is needed and no duplicate registration was observed. ✅
- Cloud chat resuming after reconnect and "no duplicated queued requests" — **not exercised** (needs auth + a real offline→online transition, not executable here).

## 5. Cache correctness — VERIFIED (by code + live cache inspection)

Reviewed the deployed `sw.js`:

- **Network-first**, and it **only caches `res.ok` responses** (`if (res && res.ok) ... cache.put`) — failed responses are not cached. ✅
- **Navigation/offline fallback**: on fetch failure, returns `caches.match(request)` or `caches.match('./index.html')`. ✅
- **Explicit cache versioning**: `CACHE = 'lumen-shell-v1'`. ✅
- **Obsolete caches removed on activate** (`caches.keys()` → delete all `!== CACHE`). ✅
- **Cross-origin handled honestly**: cross-origin and non-GET requests are ignored (`return;` with no `respondWith`), so Supabase/Anthropic/ElevenLabs/CDN calls are never intercepted or cached. ✅
- **Honesty about offline boot**: the report previously implied unconditional offline launch; corrected this pass (see §8) — a mandatory external script (`supabase-js`) is not SW-cached, so offline boot depends on the browser HTTP cache and is *reopen only*.

## 6. Security & privacy — VERIFIED

- Client secrets scan of the served `index.html`: only the Supabase **anon/publishable key** is present (public by design); **no** service-role key, **no** `sk-ant-` Anthropic key, **no** `ELEVENLABS_API_KEY` value, **no** Stripe `sk_live/sk_test` secret. ✅
- SW caches **only same-origin GETs** (static app files) — it never caches Supabase auth responses or private API data (those are cross-origin and skipped). ✅
- Chat history is per-browser `localStorage` (matches the report); `localStorage.clear()` during the fresh-user test removed it. Sign-out clears the Supabase session; authenticated API access is enforced server-side by the Edge Function on every request, so a stale client cannot fetch new private data offline. ✅
- Shared-device exposure: the SW cache holds only static app files (no per-user data), so it cannot expose another user's account data. History in `localStorage` is per-browser-profile (standard); not a new risk introduced by LC-1. ✅

## 7. Browser coverage

| Environment | Result |
| --- | --- |
| Chromium desktop (Electron 42 / Chrome 148) | ✅ tested |
| Mobile-width (375×812) Chromium | ✅ tested — no horizontal overflow, login renders |
| Real touch device (tap-to-talk path) | ⚠ **not tested** — emulation reports `maxTouchPoints: 0`; touch behavior needs a physical phone |
| Safari / iOS | ⚠ **not tested** — no Safari/iOS environment available |

## 8. Documentation accuracy (claims classified)

| Claim in `LAUNCH_CANDIDATE_1.md` | Status |
| --- | --- |
| Live on GitHub Pages + Supabase; LC-1 code served | **VERIFIED** |
| Boots cleanly, no console errors | **VERIFIED** (fresh live boot) |
| Companion 2D face + six-state machine (`window.Lumen`) | **VERIFIED** (API present; states verified in prior passes) |
| Offline banner + graceful offline messaging | **VERIFIED** |
| Service worker: network-first app-shell cache | **VERIFIED** |
| "App launches offline" (unconditional) | **CORRECTED** → offline *reopen* after an online visit; depends on HTTP-cached `supabase-js`; not first-ever offline launch |
| Foundations / history / theme available offline | **PARTIALLY VERIFIED** (present in shell/localStorage; true network-off not executed) |
| No secrets in client | **VERIFIED** |
| AI chat / lessons / voice (online) | **PARTIALLY VERIFIED** (entry points + error-free boot; not exercised end-to-end without the owner's login) |
| iOS tap-to-talk / mobile voice | **UNVERIFIED** here (needs a physical device) |

**Documentation correction made:** the "Offline Capabilities" section of `docs/LAUNCH_CANDIDATE_1.md` was rewritten to describe offline *reopen* (vs first-ever launch) and the `supabase-js` HTTP-cache dependency honestly.

## Unresolved risks

- **Offline boot is not self-contained:** `supabase-js` is not in the SW cache; offline reopen leans on the browser HTTP cache. Low impact for LC-1 (online daily use), but the "offline" story is weaker than a naive reading suggests. Hardening (cache the CDN script) is deferred.
- **Authenticated flows not independently exercised** in this pass (chat/lessons/voice) — verified only to the login gate. The owner's own daily use is the real test.
- **No physical iOS/Android/Safari verification** — mobile voice (tap-to-talk) and iOS behavior remain user-observed.

## Files changed this pass

- `docs/LAUNCH_CANDIDATE_1.md` — offline-capabilities claim corrected.
- `docs/LC1_DEPLOYMENT_VERIFICATION.md` — this report.

*(No application code changed. No launch-blocking defect found.)*

## Verdict

**VERIFIED WITH LIMITATIONS — READY FOR DAILY OBSERVATION**
