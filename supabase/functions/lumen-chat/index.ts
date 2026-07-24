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

// EdgeRuntime exists as a real global in Supabase's runtime; this declaration
// just keeps editors/type-checkers from flagging it as unknown.
declare const EdgeRuntime: { waitUntil: (promise: Promise<unknown>) => void };

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Your ElevenLabs key — set with: supabase secrets set ELEVENLABS_API_KEY=...
const ELEVENLABS_API_KEY = Deno.env.get("ELEVENLABS_API_KEY")!;

// Voices are LANGUAGE-AWARE. The multilingual model keeps the *accent* of the
// source voice, so an English-native voice reading German always sounds like an
// English speaker. To sound native, German must be spoken by a German-native
// voice and English by an English-native voice.
//
// English voice — default "Rachel", a native-English premade voice. Backwards
// compatible with the old ELEVENLABS_VOICE_ID secret.
//   supabase secrets set ELEVENLABS_VOICE_ID_EN=<voice_id>
const ELEVENLABS_VOICE_ID_EN =
  Deno.env.get("ELEVENLABS_VOICE_ID_EN") ||
  Deno.env.get("ELEVENLABS_VOICE_ID") ||
  "21m00Tcm4TlvDq8ikWAM";
// German voice — MUST be a native German speaker for authentic pronunciation.
// Defaults to the native German voice configured for this app; override with:
//   supabase secrets set ELEVENLABS_VOICE_ID_DE=<voice_id>
const ELEVENLABS_VOICE_ID_DE =
  Deno.env.get("ELEVENLABS_VOICE_ID_DE") || "7eVMgwCnXydb3CikjV7a";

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

    // The real gate: is this person on your approved list?
    const { data: approved, error: approvedErr } = await supabase
      .from("approved_users")
      .select("email")
      .eq("email", email)
      .maybeSingle();

    if (approvedErr || !approved) {
      return new Response(
        JSON.stringify({ error: "not approved yet — ask the admin to add this email" }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const body = await req.json();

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
      // fallback. German uses slightly higher similarity + a touch of speaker
      // boost for crisp pronunciation, spoken a hair slower for the learner.
      const german = resolveGerman(rawText, body.lang);
      const language: "de" | "en" = german ? "de" : "en";
      const voiceId = german ? ELEVENLABS_VOICE_ID_DE : ELEVENLABS_VOICE_ID_EN;
      const settings = german
        ? { stability: 0.5, similarity_boost: 0.8, style: 0.0, use_speaker_boost: true, speed: 0.9 }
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

      // The ElevenLabs call, used only on a cache miss. Keeps the DE→EN voice
      // fallback and reports which voice actually produced the audio.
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
          let res = await callEleven(voiceId);
          let usedVoiceId = voiceId;
          if (!res.ok && german && voiceId !== ELEVENLABS_VOICE_ID_EN) {
            console.warn(
              `[tts] German voice ${voiceId} unavailable (HTTP ${res.status}); ` +
              `falling back to English voice ${ELEVENLABS_VOICE_ID_EN}.`,
            );
            res = await callEleven(ELEVENLABS_VOICE_ID_EN);
            usedVoiceId = ELEVENLABS_VOICE_ID_EN;
          }
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            return { ok: false, status: res.status, errorText: errText.slice(0, 200) };
          }
          return { ok: true, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), usedVoiceId };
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
