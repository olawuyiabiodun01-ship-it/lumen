// Deploy path: supabase/functions/lumen-chat/index.ts
// Deploy with:  supabase functions deploy lumen-chat
// Set the secret with:  supabase secrets set ANTHROPIC_API_KEY=sk-ant-your-real-key
//
// This function is the ONLY thing that ever sees your real Anthropic key.
// The browser app never has it.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { resolveGerman } from "./lang.ts";
import {
  computeCacheKey,
  normalizeText,
  serveCachedTts,
  storagePath,
  textHash,
  type CanonicalTtsInput,
  type TtsCacheDeps,
  type TtsCacheResult,
} from "./tts_cache.ts";
import {
  addDays,
  buildLessonContentPrompt,
  computeOverall,
  defaultProgress,
  parseLessonContent,
  scheduleReview,
  selectNextCurriculumId,
  type CurriculumRow,
  type ProgressRow,
} from "./lesson.ts";
import { isEntitled } from "../_shared/billing.ts";

// EdgeRuntime exists as a real global in Supabase's runtime; this declaration
// just keeps editors/type-checkers from flagging it as unknown.
declare const EdgeRuntime: { waitUntil: (promise: Promise<unknown>) => void };

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Your ElevenLabs key — set with: supabase secrets set ELEVENLABS_API_KEY=...
const ELEVENLABS_API_KEY = Deno.env.get("ELEVENLABS_API_KEY")!;

// SINGLE VOICE for all speech. German and English are both spoken by the same
// ElevenLabs voice, so the whole conversation — German corrections, German
// examples, English explanations, and normal chatbot replies — sounds like one
// consistent speaker. The multilingual model carries this one voice across
// languages, so there is no per-language speaker routing anymore.
//
// Language is still detected below, but ONLY to tune pronunciation / model
// parameters, the browser fallback, and response metadata — never to select a
// different ElevenLabs speaker. Override the single voice with:
//   supabase secrets set ELEVENLABS_VOICE_ID=<voice_id>
const ELEVENLABS_VOICE_ID =
  Deno.env.get("ELEVENLABS_VOICE_ID") || "7eVMgwCnXydb3CikjV7a";

// Only this email can see per-user token usage. Override anytime by setting
// an ADMIN_EMAIL secret instead, without touching this code.
const ADMIN_EMAIL = (Deno.env.get("ADMIN_EMAIL") || "olawuyiabiodun01@gmail.com").toLowerCase();

// ---- TTS CACHE CONFIG ----
// Private bucket that holds generated audio. Never made public; only this
// function (service role) reads or writes it.
const TTS_BUCKET = "tts-audio-cache";
const TTS_MODEL_ID = "eleven_multilingual_v2";
// How long a cached clip stays valid. Configurable; defaults to 90 days.
const TTS_CACHE_RETENTION_DAYS = (() => {
  const n = parseInt(Deno.env.get("TTS_CACHE_RETENTION_DAYS") || "90", 10);
  return Number.isFinite(n) && n > 0 ? n : 90;
})();

// Tighten this to your real site URL once it's hosted, e.g. "https://your-app.netlify.app"
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  // Let the browser read the cache-status header for debugging.
  "Access-Control-Expose-Headers": "X-TTS-Cache",
};

// Create the private cache bucket once per instance if it isn't there yet.
let ttsBucketReady = false;
// deno-lint-ignore no-explicit-any -- SupabaseClient's deep generics fight the
// inferred createClient() return type here; the storage call is all we need.
async function ensureTtsBucket(supabase: any) {
  if (ttsBucketReady) return;
  const { error } = await supabase.storage.createBucket(TTS_BUCKET, { public: false });
  if (error && !/already|duplicate|exists/i.test(error.message)) throw error;
  ttsBucketReady = true;
}

// Coalesce concurrent identical requests within this instance to a single
// execution, so we don't fire duplicate ElevenLabs calls for the same key.
// Cross-instance concurrency is still handled by the unique cache_key constraint.
const ttsInFlight = new Map<string, Promise<TtsCacheResult>>();
function dedupeTts(key: string, run: () => Promise<TtsCacheResult>): Promise<TtsCacheResult> {
  const existing = ttsInFlight.get(key);
  if (existing) return existing;
  const p = run().finally(() => ttsInFlight.delete(key));
  ttsInFlight.set(key, p);
  return p;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace("Bearer ", "").trim();
    if (!token) {
      return new Response(JSON.stringify({ error: "missing auth token" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    // Confirm this is a real, currently-valid Supabase session.
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user?.email) {
      return new Response(JSON.stringify({ error: "invalid or expired session" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const email = userData.user.email.toLowerCase();

    // The real gate: a valid subscription entitles the user. Enforced here, on
    // every request, so access is denied in real time the moment a subscription
    // lapses — even if the browser still holds a valid (1-hour) JWT. The
    // approved_users table is kept as a manual override for admins, comps, and
    // testers, so they never need a paid subscription.
    const { data: sub } = await supabase
      .from("subscriptions")
      .select("status, current_period_end")
      .eq("user_id", userData.user.id)
      .maybeSingle();
    const entitlement = isEntitled(sub, new Date());

    let allowed = entitlement.entitled;
    if (!allowed) {
      const { data: approved } = await supabase
        .from("approved_users").select("email").eq("email", email).maybeSingle();
      allowed = !!approved;
    }

    if (!allowed) {
      // 402 Payment Required → the frontend routes to the paywall / resubscribe
      // screen based on `state` ('none' = never subscribed, 'expired' = lapsed).
      return new Response(
        JSON.stringify({ error: "subscription_required", state: entitlement.state }),
        { status: 402, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const body = await req.json();

    // ---- ENTITLEMENT PING ----
    // Cheap "am I allowed in?" check the frontend calls to pick a screen. Reaching
    // here means the gate above already passed (subscription OR approved_users
    // override), so the answer is always yes; `state` lets the UI show a grace
    // banner when a subscription is in its dunning window.
    if (body.mode === "entitlement") {
      return new Response(
        JSON.stringify({ ok: true, state: entitlement.state }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // ---- TEXT-TO-SPEECH MODE ----
    // Converts one sentence to natural multilingual speech via ElevenLabs, with
    // a persistent cache (Supabase Storage + tts_audio_cache table) in front so
    // the same clip is never paid for twice. Returns raw audio bytes on both a
    // cache HIT and MISS; the frontend falls back to the browser's built-in
    // voice if ElevenLabs itself fails.
    if (body.mode === "tts") {
      const rawText = (body.text || "").trim();
      if (!rawText) {
        return new Response(JSON.stringify({ error: "missing text" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Resolve everything that can change the audio BEFORE keying the cache.
      // Explicit `lang` metadata from the client wins; the text heuristic is the
      // fallback. Language only tunes the model parameters — the voice is always
      // the same. German uses slightly higher similarity + a touch of speaker
      // boost for crisp pronunciation, spoken a hair slower for the learner
      // (the slow German learning playback is preserved via `speed: 0.9`).
      const german = resolveGerman(rawText, body.lang);
      const language: "de" | "en" = german ? "de" : "en";
      // One voice for both languages. Because voiceId is part of the cache key,
      // any audio cached under a previous (different) voice simply keys
      // differently and is never reused.
      const voiceId = ELEVENLABS_VOICE_ID;
      // Optional extra-slow playback for the Daily Lesson's "Slow" pronunciation
      // button. It only slows German (the learning language) and, because speed
      // is part of the cache key, caches independently from the normal clip. The
      // default German speed (0.9) is unchanged, so normal playback is untouched.
      const slow = body.slow === true && german;
      const settings = german
        ? { stability: 0.5, similarity_boost: 0.8, style: 0.0, use_speaker_boost: true, speed: slow ? 0.6 : 0.9 }
        : { stability: 0.5, similarity_boost: 0.75, style: 0.0, use_speaker_boost: true, speed: 1.0 };

      const normalizedText = normalizeText(rawText);
      const canonical: CanonicalTtsInput = {
        text: normalizedText,
        language,
        voiceId,
        modelId: TTS_MODEL_ID,
        speed: settings.speed,
        stability: settings.stability,
        similarityBoost: settings.similarity_boost,
        style: settings.style,
        speakerBoost: settings.use_speaker_boost,
        pronunciationDictionaryIds: [],
      };
      const cacheKey = await computeCacheKey(canonical);
      const objectPath = storagePath(language, voiceId, cacheKey);
      const tHash = await textHash(normalizedText);
      const expiresAt = new Date(
        Date.now() + TTS_CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString();

      // The ElevenLabs call, used only on a cache miss. A single voice serves
      // both languages, so there is no per-language voice fallback to manage.
      const callEleven = (id: string) =>
        fetch(`https://api.elevenlabs.io/v1/text-to-speech/${id}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "xi-api-key": ELEVENLABS_API_KEY,
            "Accept": "audio/mpeg",
          },
          body: JSON.stringify({ text: normalizedText, model_id: TTS_MODEL_ID, voice_settings: settings }),
        });

      await ensureTtsBucket(supabase);

      const deps: TtsCacheDeps = {
        lookup: async (key) => {
          const { data, error } = await supabase
            .from("tts_audio_cache")
            .select("cache_key, storage_path, mime_type")
            .eq("cache_key", key)
            .maybeSingle();
          if (error) throw error;
          return data ?? null;
        },
        download: async (path) => {
          const { data, error } = await supabase.storage.from(TTS_BUCKET).download(path);
          if (error || !data) return null;
          return new Uint8Array(await data.arrayBuffer());
        },
        touch: async (key) => {
          const { error } = await supabase.rpc("tts_cache_touch", { p_cache_key: key });
          if (error) throw error;
        },
        synthesize: async () => {
          const res = await callEleven(voiceId);
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            return { ok: false, status: res.status, errorText: errText.slice(0, 200) };
          }
          return { ok: true, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), usedVoiceId: voiceId };
        },
        upload: async (path, bytes, mime) => {
          // upsert:true keeps concurrent same-path writes idempotent (no orphan).
          const { error } = await supabase.storage.from(TTS_BUCKET)
            .upload(path, bytes, { contentType: mime, upsert: true });
          return !error;
        },
        insertRecord: async (rec) => {
          const { error } = await supabase.from("tts_audio_cache").insert(rec);
          if (error) {
            if (error.code === "23505") return "conflict"; // another request won the race
            throw error;
          }
          return "inserted";
        },
        deleteStale: async (key, path) => {
          await supabase.from("tts_audio_cache").delete().eq("cache_key", key);
          await supabase.storage.from(TTS_BUCKET).remove([path]);
        },
        // Log safely — no keys, headers, or audio bytes, just a short reason.
        logError: (msg, err) =>
          console.error(`[tts-cache] ${msg}: ${err instanceof Error ? err.message : String(err)}`),
      };

      const result = await dedupeTts(cacheKey, () =>
        serveCachedTts(
          { cacheKey, storagePath: objectPath, textHash: tHash, language, voiceId, modelId: TTS_MODEL_ID, mime: "audio/mpeg", expiresAt },
          deps,
        ));

      if (result.synthFailed || !result.bytes) {
        return new Response(
          JSON.stringify({ error: "ElevenLabs TTS failed: " + (result.errorText || "") }),
          { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      // Cast: Deno's lib types `Uint8Array<ArrayBufferLike>` doesn't line up
      // with BodyInit, though it's a valid body at runtime.
      return new Response(result.bytes as unknown as BodyInit, {
        headers: { ...corsHeaders, "Content-Type": result.mime, "X-TTS-Cache": result.cache },
      });
    }

    // ===================================================================
    // DAILY GERMAN LESSON MODES
    // ===================================================================
    // Shared helpers for the lesson modes below. `lesson_type` carries through
    // everything (default 'word_of_day') so future types slot in unchanged.
    const LESSON_TYPE: string = (body.lesson_type as string) || "word_of_day";
    const jsonHeaders = { ...corsHeaders, "Content-Type": "application/json" };
    const numOrUndef = (v: unknown) => (typeof v === "number" && !Number.isNaN(v) ? v : undefined);
    const numOrNull = (v: unknown) => (typeof v === "number" && !Number.isNaN(v) ? v : null);
    const todayOr = (v: unknown) =>
      (typeof v === "string" && v.length >= 10 ? v : new Date().toISOString()).slice(0, 10);

    // Get-or-generate the rich lesson content for a word, cached in lesson_content
    // so Claude is paid for each word only once. Returns null if generation fails
    // (the frontend still shows the header/pronunciation from the curriculum row).
    async function ensureLessonContent(row: CurriculumRow): Promise<Record<string, unknown> | null> {
      const { data: existing } = await supabase
        .from("lesson_content")
        .select("content")
        .eq("curriculum_id", row.id)
        .eq("lesson_type", LESSON_TYPE)
        .order("content_version", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (existing?.content) return existing.content;

      const { system, user } = buildLessonContentPrompt(row, LESSON_TYPE as "word_of_day");
      // Strict JSON occasionally needs a second attempt.
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": ANTHROPIC_API_KEY,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            // Haiku 4.5 is much faster than Sonnet for this structured generation,
            // which is what cut the first-open latency; the content is cached after.
            model: "claude-haiku-4-5-20251001",
            max_tokens: 5000,
            system,
            messages: [{ role: "user", content: user }],
          }),
        });
        if (!res.ok) continue;
        const data = await res.json();
        // deno-lint-ignore no-explicit-any
        const text = (data.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim();
        const parsed = parseLessonContent(text);
        if (parsed) {
          // Cache it. A unique-conflict just means a concurrent request already
          // wrote it — harmless, we return what we generated.
          await supabase.from("lesson_content").insert({
            curriculum_id: row.id, lesson_type: LESSON_TYPE, content: parsed, content_version: 1,
          });
          return parsed;
        }
      }
      return null;
    }

    // Fast cache-only read (NO generation) — used by lesson_today so opening a
    // lesson never blocks on Claude. The rich content is fetched separately via
    // the lesson_content mode once the card is already on screen.
    async function lookupLessonContent(curriculumId: string): Promise<Record<string, unknown> | null> {
      const { data } = await supabase
        .from("lesson_content").select("content")
        .eq("curriculum_id", curriculumId).eq("lesson_type", LESSON_TYPE)
        .order("content_version", { ascending: false }).limit(1).maybeSingle();
      return data?.content ?? null;
    }

    // Dashboard counts for the notebook + progress panel.
    async function lessonProgressSummary(userEmail: string) {
      const { data: rows } = await supabase
        .from("user_vocab_progress")
        .select("status, times_reviewed, times_forgotten")
        .eq("user_email", userEmail);
      const r = rows || [];
      return {
        learned: r.length,
        mastered: r.filter((x) => x.status === "mastered").length,
        difficult: r.filter((x) => x.status === "difficult").length,
        forgotten: r.filter((x) => (x.times_forgotten || 0) > 0).length,
        reviewed: r.reduce((a, x) => a + (x.times_reviewed || 0), 0),
      };
    }

    const curriculumCols = "id, seq, word, lemma, part_of_speech, cefr_level, category";

    // ---- TODAY'S LESSON ----
    // Returns today's lesson, assigning one on the first call of the day. The
    // (user, date, type) unique constraint makes this idempotent and race-safe,
    // so the same lesson stays available all day and re-opening never re-rolls it.
    if (body.mode === "lesson_today") {
      const today = todayOr(body.date);

      const { data: existingDaily } = await supabase
        .from("user_daily_lesson")
        .select("*")
        .eq("user_email", email)
        .eq("lesson_date", today)
        .eq("lesson_type", LESSON_TYPE)
        .maybeSingle();

      let curriculumId: string;
      let isReview: boolean;

      if (existingDaily) {
        curriculumId = existingDaily.curriculum_id;
        isReview = existingDaily.is_review;
      } else {
        const { data: curriculum } = await supabase
          .from("lesson_curriculum")
          .select(curriculumCols)
          .eq("lesson_type", LESSON_TYPE)
          .eq("active", true)
          .order("seq", { ascending: true });
        const { data: progress } = await supabase
          .from("user_vocab_progress")
          .select("*")
          .eq("user_email", email);

        const sel = selectNextCurriculumId(
          (curriculum || []) as CurriculumRow[],
          (progress || []) as ProgressRow[],
          today,
        );
        if (!sel) {
          return new Response(JSON.stringify({ error: "no curriculum configured" }), { status: 500, headers: jsonHeaders });
        }
        curriculumId = sel.curriculumId;
        isReview = sel.isReview;

        const { error: insErr } = await supabase.from("user_daily_lesson").insert({
          user_email: email, lesson_date: today, curriculum_id: curriculumId, lesson_type: LESSON_TYPE, is_review: isReview,
        });
        if (insErr && insErr.code === "23505") {
          // Another request assigned first — adopt its choice.
          const { data: raced } = await supabase
            .from("user_daily_lesson").select("*")
            .eq("user_email", email).eq("lesson_date", today).eq("lesson_type", LESSON_TYPE).maybeSingle();
          if (raced) { curriculumId = raced.curriculum_id; isReview = raced.is_review; }
        }

        // First sight of this word → create its notebook row (counts as "seen"
        // for selection; times_reviewed stays 0 until the lesson is actually scored).
        const { data: prevProg } = await supabase
          .from("user_vocab_progress").select("curriculum_id")
          .eq("user_email", email).eq("curriculum_id", curriculumId).maybeSingle();
        if (!prevProg) {
          await supabase.from("user_vocab_progress").insert({
            user_email: email, curriculum_id: curriculumId, status: "learning",
          });
        }
      }

      const { data: row } = await supabase
        .from("lesson_curriculum").select(curriculumCols).eq("id", curriculumId).maybeSingle();
      if (!row) {
        return new Response(JSON.stringify({ error: "lesson word not found" }), { status: 500, headers: jsonHeaders });
      }
      // Cache-only: returns instantly. If the word's content isn't generated yet,
      // this is null and the frontend fetches it via `lesson_content` next.
      const content = await lookupLessonContent(curriculumId);

      return new Response(JSON.stringify({
        date: today,
        lesson_type: LESSON_TYPE,
        is_review: isReview,
        curriculum: row,
        content,
        scores: existingDaily
          ? {
            quiz: existingDaily.quiz_score, pronunciation: existingDaily.pronunciation_score,
            grammar: existingDaily.grammar_score, conversation: existingDaily.conversation_score,
            overall: existingDaily.overall_mastery,
          }
          : null,
        progress_summary: await lessonProgressSummary(email),
      }), { headers: jsonHeaders });
    }

    // ---- RICH LESSON CONTENT (the slow half) ----
    // Get-or-generate the textbook content for a word and cache it. Called by the
    // frontend AFTER the lesson card is already on screen, so the open is instant
    // and the chapter fills in a moment later.
    if (body.mode === "lesson_content") {
      const curriculumId = body.curriculum_id as string;
      if (!curriculumId) {
        return new Response(JSON.stringify({ error: "missing curriculum_id" }), { status: 400, headers: jsonHeaders });
      }
      const { data: row } = await supabase
        .from("lesson_curriculum").select(curriculumCols).eq("id", curriculumId).maybeSingle();
      if (!row) {
        return new Response(JSON.stringify({ error: "lesson word not found" }), { status: 404, headers: jsonHeaders });
      }
      const content = await ensureLessonContent(row as CurriculumRow);
      return new Response(JSON.stringify({ content }), { headers: jsonHeaders });
    }

    // ---- ADVANCE TO THE NEXT WORD (learner is satisfied, move on early) ----
    // Marks the current word as reviewed once (so it leaves the "pending" tier
    // and is scheduled for a later review — without inventing quiz scores),
    // selects the next word (skipping the one just finished), and repoints
    // today's lesson to it. Reopening then shows the new word.
    if (body.mode === "lesson_advance") {
      const today = todayOr(body.date);
      const currentId = body.curriculum_id as string | undefined;

      if (currentId) {
        const { data: prevProg } = await supabase
          .from("user_vocab_progress").select("*")
          .eq("user_email", email).eq("curriculum_id", currentId).maybeSingle();
        const prev: ProgressRow = prevProg ? (prevProg as ProgressRow) : defaultProgress(currentId);
        const interval = Math.max(2, prev.interval_days);
        await supabase.from("user_vocab_progress").upsert({
          user_email: email,
          curriculum_id: currentId,
          status: prev.status,
          times_reviewed: Math.max(1, prev.times_reviewed + 1),
          interval_days: interval,
          next_review_at: addDays(today, interval),
          last_reviewed_at: new Date().toISOString(),
          first_seen_at: prevProg?.first_seen_at || new Date().toISOString(),
        }, { onConflict: "user_email,curriculum_id" });
      }

      const { data: curriculum } = await supabase
        .from("lesson_curriculum").select(curriculumCols)
        .eq("lesson_type", LESSON_TYPE).eq("active", true).order("seq", { ascending: true });
      const { data: progress } = await supabase
        .from("user_vocab_progress").select("*").eq("user_email", email);
      const sel = selectNextCurriculumId(
        (curriculum || []) as CurriculumRow[], (progress || []) as ProgressRow[], today, currentId,
      );
      if (!sel) {
        return new Response(JSON.stringify({ error: "no more words available" }), { status: 500, headers: jsonHeaders });
      }

      // Repoint today's lesson to the new word (clears the previous word's scores).
      await supabase.from("user_daily_lesson").upsert({
        user_email: email, lesson_date: today, curriculum_id: sel.curriculumId, lesson_type: LESSON_TYPE,
        is_review: sel.isReview, quiz_score: null, pronunciation_score: null,
        grammar_score: null, conversation_score: null, overall_mastery: null,
      }, { onConflict: "user_email,lesson_date,lesson_type" });

      const { data: np } = await supabase
        .from("user_vocab_progress").select("curriculum_id")
        .eq("user_email", email).eq("curriculum_id", sel.curriculumId).maybeSingle();
      if (!np) {
        await supabase.from("user_vocab_progress").insert({
          user_email: email, curriculum_id: sel.curriculumId, status: "learning",
        });
      }

      const { data: row } = await supabase
        .from("lesson_curriculum").select(curriculumCols).eq("id", sel.curriculumId).maybeSingle();
      const content = row ? await lookupLessonContent(sel.curriculumId) : null;
      return new Response(JSON.stringify({
        date: today, lesson_type: LESSON_TYPE, is_review: sel.isReview,
        curriculum: row, content, scores: null,
        progress_summary: await lessonProgressSummary(email),
      }), { headers: jsonHeaders });
    }

    // ---- REVIEW A PAST LESSON ----
    if (body.mode === "lesson_review") {
      const date = todayOr(body.date);
      const { data: daily } = await supabase
        .from("user_daily_lesson").select("*")
        .eq("user_email", email).eq("lesson_date", date).eq("lesson_type", LESSON_TYPE).maybeSingle();
      if (!daily) {
        return new Response(JSON.stringify({ error: "no lesson for that date" }), { status: 404, headers: jsonHeaders });
      }
      const { data: row } = await supabase
        .from("lesson_curriculum").select(curriculumCols).eq("id", daily.curriculum_id).maybeSingle();
      const content = row ? await ensureLessonContent(row as CurriculumRow) : null;
      return new Response(JSON.stringify({
        date, lesson_type: LESSON_TYPE, is_review: daily.is_review, curriculum: row, content,
        scores: {
          quiz: daily.quiz_score, pronunciation: daily.pronunciation_score,
          grammar: daily.grammar_score, conversation: daily.conversation_score, overall: daily.overall_mastery,
        },
        progress_summary: await lessonProgressSummary(email),
      }), { headers: jsonHeaders });
    }

    // ---- SCORE A LESSON (quiz / pronunciation / grammar / conversation) ----
    // Persists the day's scores and advances spaced repetition. The mastery rules
    // (never mastered after one day, poor → review tomorrow) live in lesson.ts.
    if (body.mode === "lesson_score") {
      const curriculumId = body.curriculum_id as string;
      if (!curriculumId) {
        return new Response(JSON.stringify({ error: "missing curriculum_id" }), { status: 400, headers: jsonHeaders });
      }
      const date = todayOr(body.date);
      const s = body.scores || {};

      const { data: prevProg } = await supabase
        .from("user_vocab_progress").select("*")
        .eq("user_email", email).eq("curriculum_id", curriculumId).maybeSingle();
      const prev: ProgressRow = prevProg
        ? (prevProg as ProgressRow)
        : defaultProgress(curriculumId);

      const up = scheduleReview(prev, {
        quiz: numOrUndef(s.quiz),
        pronunciation: numOrUndef(s.pronunciation),
        grammar: numOrUndef(s.grammar),
        conversation: numOrUndef(s.conversation),
      }, date);

      await supabase.from("user_vocab_progress").upsert({
        user_email: email,
        curriculum_id: curriculumId,
        status: up.status,
        pronunciation_accuracy: up.pronunciation_accuracy,
        grammar_accuracy: up.grammar_accuracy,
        vocab_recall: up.vocab_recall,
        speaking_confidence: up.speaking_confidence,
        times_reviewed: up.times_reviewed,
        times_forgotten: up.times_forgotten,
        ease: up.ease,
        interval_days: up.interval_days,
        next_review_at: up.next_review_at,
        last_reviewed_at: new Date().toISOString(),
        first_seen_at: prevProg?.first_seen_at || new Date().toISOString(),
      }, { onConflict: "user_email,curriculum_id" });

      await supabase.from("user_daily_lesson").update({
        quiz_score: numOrNull(s.quiz),
        pronunciation_score: numOrNull(s.pronunciation),
        grammar_score: numOrNull(s.grammar),
        conversation_score: numOrNull(s.conversation),
        overall_mastery: up.overall,
      }).eq("user_email", email).eq("lesson_date", date).eq("lesson_type", LESSON_TYPE);

      return new Response(JSON.stringify({
        ok: true, progress: up, progress_summary: await lessonProgressSummary(email),
      }), { headers: jsonHeaders });
    }

    // ---- VOCABULARY NOTEBOOK ----
    if (body.mode === "notebook") {
      const f = body.filters || {};
      let q = supabase
        .from("user_vocab_progress")
        .select("*, lesson_curriculum!inner(word, lemma, part_of_speech, cefr_level, category, seq)")
        .eq("user_email", email);
      if (f.status) q = q.eq("status", f.status);
      if (f.pos) q = q.eq("lesson_curriculum.part_of_speech", f.pos);
      if (f.level) q = q.eq("lesson_curriculum.cefr_level", f.level);
      if (f.category) q = q.eq("lesson_curriculum.category", f.category);
      const { data: rows, error: nbErr } = await q.order("last_reviewed_at", { ascending: false, nullsFirst: false });
      if (nbErr) {
        return new Response(JSON.stringify({ error: nbErr.message }), { status: 500, headers: jsonHeaders });
      }
      return new Response(JSON.stringify({
        words: rows || [], summary: await lessonProgressSummary(email),
      }), { headers: jsonHeaders });
    }

    // ---- BACKGROUND TAGGING MODE ----
    // The frontend fires this after speaking its reply, without waiting on it.
    // It classifies whether a correction happened and logs the category.
    if (body.mode === "tag") {
      const classifyRes = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 60,
          system: 'You classify whether a German-practice correction happened in this exchange. ' +
            'Reply with ONLY compact JSON, no prose, no markdown: {"mistake":true|false,"category":"short label"}. ' +
            'Categories should be short and reusable, e.g. "der/die/das gender", "verb conjugation", "word order", "case endings", "separable verbs", "adjective endings". ' +
            'If no real German mistake was corrected, return {"mistake":false,"category":""}.',
          messages: [{
            role: "user",
            content: "Person said: " + (body.userText || "") + "\nLumen replied: " + (body.assistantText || ""),
          }],
        }),
      });
      const classifyData = await classifyRes.json();
      const text = (classifyData.content || [])
        .filter((b: any) => b.type === "text")
        .map((b: any) => b.text)
        .join("")
        .trim();

      let parsed = { mistake: false, category: "" };
      try { parsed = JSON.parse(text); } catch (_e) { /* ignore malformed classification, just skip logging */ }

      if (parsed.mistake && parsed.category) {
        await supabase.from("mistake_log").insert({
          user_email: email,
          category: parsed.category,
          example: (body.userText || "").slice(0, 300),
        });
      }

      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- ADMIN USAGE MODE ----
    // Only the designated admin email can see this. Everyone else gets a 403,
    // even if they somehow trigger this request directly.
    if (body.mode === "admin_usage") {
      if (email !== ADMIN_EMAIL) {
        return new Response(JSON.stringify({ error: "admin only" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { data: rows, error: rowsErr } = await supabase
        .from("token_usage")
        .select("user_email, input_tokens, output_tokens");

      if (rowsErr) {
        return new Response(JSON.stringify({ error: rowsErr.message }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const summary: Record<string, { input: number; output: number; messages: number }> = {};
      for (const row of rows || []) {
        const key = row.user_email;
        if (!summary[key]) summary[key] = { input: 0, output: 0, messages: 0 };
        summary[key].input += row.input_tokens || 0;
        summary[key].output += row.output_tokens || 0;
        summary[key].messages += 1;
      }

      return new Response(JSON.stringify({ summary }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- ADMIN: LIST APPROVED USERS ----
    if (body.mode === "admin_list_users") {
      if (email !== ADMIN_EMAIL) {
        return new Response(JSON.stringify({ error: "admin only" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: users, error: usersErr } = await supabase
        .from("approved_users")
        .select("email, added_at")
        .order("added_at", { ascending: false });
      if (usersErr) {
        return new Response(JSON.stringify({ error: usersErr.message }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ users }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- ADMIN: ADD APPROVED USER ----
    if (body.mode === "admin_add_user") {
      if (email !== ADMIN_EMAIL) {
        return new Response(JSON.stringify({ error: "admin only" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const newEmail = (body.email || "").trim().toLowerCase();
      if (!newEmail || !newEmail.includes("@")) {
        return new Response(JSON.stringify({ error: "invalid email" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { error: insertErr } = await supabase
        .from("approved_users")
        .insert({ email: newEmail });
      // 23505 = unique violation, i.e. already approved — treat as success, not an error
      if (insertErr && insertErr.code !== "23505") {
        return new Response(JSON.stringify({ error: insertErr.message }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- ADMIN: REMOVE APPROVED USER ----
    if (body.mode === "admin_remove_user") {
      if (email !== ADMIN_EMAIL) {
        return new Response(JSON.stringify({ error: "admin only" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const targetEmail = (body.email || "").trim().toLowerCase();
      if (!targetEmail) {
        return new Response(JSON.stringify({ error: "invalid email" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (targetEmail === ADMIN_EMAIL) {
        return new Response(JSON.stringify({ error: "can't remove the admin account" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { error: deleteErr } = await supabase
        .from("approved_users")
        .delete()
        .eq("email", targetEmail);
      if (deleteErr) {
        return new Response(JSON.stringify({ error: deleteErr.message }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- NORMAL CHAT MODE ----
    // Check for recent recurring mistakes and gently nudge the system prompt,
    // without an extra LLM call — just one fast table lookup.
    let patternNote = "";
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data: recent } = await supabase
      .from("mistake_log")
      .select("category")
      .eq("user_email", email)
      .gte("created_at", thirtyDaysAgo);

    if (recent && recent.length) {
      const counts: Record<string, number> = {};
      for (const row of recent) counts[row.category] = (counts[row.category] || 0) + 1;
      const top = Object.entries(counts).filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1])[0];
      if (top) {
        patternNote = ` Heads up: this learner has mixed up "${top[0]}" ${top[1]} times recently — if it comes up again, ` +
          `gently point out the pattern as a warm, friendly observation, not a lecture.`;
      }
    }

    // Strip fields that are not part of the Anthropic Messages API before forwarding.
    const { language: _lang, mode: _mode, ...anthropicFields } = body;
    const augmentedBody = { ...anthropicFields, system: (body.system || "") + patternNote };

    const anthropicRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(augmentedBody),
    });

    // Split the stream: one half goes straight to the client (unaffected,
    // still fast), the other half is read in the background just to extract
    // token counts for the admin usage table.
    const [streamToClient, streamToCount] = anthropicRes.body!.tee();

    EdgeRuntime.waitUntil((async () => {
      try {
        const reader = streamToCount.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let inputTokens = 0;
        let outputTokens = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (value) {
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith("data:")) continue;
              const jsonStr = trimmed.slice(5).trim();
              if (!jsonStr || jsonStr === "[DONE]") continue;
              try {
                const evt = JSON.parse(jsonStr);
                if (evt.type === "message_start" && evt.message?.usage?.input_tokens) {
                  inputTokens = evt.message.usage.input_tokens;
                }
                if (evt.type === "message_delta" && evt.usage?.output_tokens) {
                  outputTokens = evt.usage.output_tokens;
                }
              } catch (_e) { /* ignore unparsable lines */ }
            }
          }
          if (done) break;
        }
        if (inputTokens || outputTokens) {
          await supabase.from("token_usage").insert({
            user_email: email,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
          });
        }
      } catch (e) {
        console.error("usage logging failed (non-critical):", e);
      }
    })());

    // Stream Anthropic's response straight through so sentence-by-sentence
    // speech still works on the frontend.
    return new Response(streamToClient, {
      status: anthropicRes.status,
      headers: { ...corsHeaders, "Content-Type": "text/event-stream" },
    });
  } catch (e) {
    console.error("lumen-chat error:", e);
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
