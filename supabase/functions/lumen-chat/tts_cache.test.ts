// Tests for the persistent TTS cache core.
// Run:  deno test supabase/functions/lumen-chat/tts_cache.test.ts
import { assert, assertEquals, assertNotEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  computeCacheKey,
  normalizeText,
  serveCachedTts,
  storagePath,
  textHash,
  type CanonicalTtsInput,
  type InsertFields,
  type TtsCacheDeps,
  type TtsCacheParams,
} from "./tts_cache.ts";

const DE_VOICE = "7eVMgwCnXydb3CikjV7a";
const EN_VOICE = "21m00Tcm4TlvDq8ikWAM";

function baseCanonical(over: Partial<CanonicalTtsInput> = {}): CanonicalTtsInput {
  return {
    text: "Hallo Welt.",
    language: "de",
    voiceId: DE_VOICE,
    modelId: "eleven_multilingual_v2",
    speed: 0.9,
    stability: 0.5,
    similarityBoost: 0.8,
    style: 0.0,
    speakerBoost: true,
    pronunciationDictionaryIds: [],
    ...over,
  };
}

async function paramsFor(c: CanonicalTtsInput): Promise<TtsCacheParams> {
  const cacheKey = await computeCacheKey(c);
  return {
    cacheKey,
    storagePath: storagePath(c.language, c.voiceId, cacheKey),
    textHash: await textHash(c.text),
    language: c.language,
    voiceId: c.voiceId,
    modelId: c.modelId,
    mime: "audio/mpeg",
    expiresAt: null,
  };
}

// In-memory stand-in for Supabase Storage + Postgres + ElevenLabs.
class Fake {
  records = new Map<string, InsertFields & { hit_count: number }>();
  storage = new Map<string, Uint8Array>();
  elCalls = 0;
  logs: string[] = [];
  lookupThrows = false;
  uploadFails = false;
  synthOk = true;
  usedVoiceId: string | undefined = undefined;
  audio = new Uint8Array([1, 2, 3, 4]);

  deps(keyedVoiceId: string): TtsCacheDeps {
    return {
      lookup: async (k) => {
        if (this.lookupThrows) throw new Error("db unavailable");
        const r = this.records.get(k);
        return r ? { cache_key: r.cache_key, storage_path: r.storage_path, mime_type: r.mime_type } : null;
      },
      download: async (p) => this.storage.get(p) ?? null,
      touch: async (k) => { const r = this.records.get(k); if (r) r.hit_count += 1; },
      synthesize: async () => {
        this.elCalls += 1;
        if (!this.synthOk) return { ok: false, status: 502, errorText: "elevenlabs down" };
        return { ok: true, status: 200, bytes: this.audio, usedVoiceId: this.usedVoiceId ?? keyedVoiceId };
      },
      upload: async (p, bytes) => { if (this.uploadFails) return false; this.storage.set(p, bytes); return true; },
      insertRecord: async (rec) => {
        if (this.records.has(rec.cache_key)) return "conflict";
        this.records.set(rec.cache_key, { ...rec, hit_count: 0 });
        return "inserted";
      },
      deleteStale: async (k, p) => { this.records.delete(k); this.storage.delete(p); },
      logError: (m, e) => this.logs.push(`${m}: ${e instanceof Error ? e.message : String(e)}`),
    };
  }
}

// ---- key derivation -------------------------------------------------------

Deno.test("first request is a MISS and calls ElevenLabs exactly once", async () => {
  const fake = new Fake();
  const p = await paramsFor(baseCanonical());
  const r = await serveCachedTts(p, fake.deps(p.voiceId));
  assertEquals(r.cache, "MISS");
  assertEquals(fake.elCalls, 1);
  assert(r.bytes && r.bytes.length > 0);
  assertEquals(fake.records.size, 1);
  assert(fake.storage.has(p.storagePath));
});

Deno.test("second identical request is a HIT with no new ElevenLabs call", async () => {
  const fake = new Fake();
  const p = await paramsFor(baseCanonical());
  await serveCachedTts(p, fake.deps(p.voiceId));
  const r2 = await serveCachedTts(p, fake.deps(p.voiceId));
  assertEquals(r2.cache, "HIT");
  assertEquals(fake.elCalls, 1); // unchanged
  assertEquals(fake.records.get(p.cacheKey)!.hit_count, 1); // touched once
});

Deno.test("different German and English voices produce different keys", async () => {
  const de = await computeCacheKey(baseCanonical({ language: "de", voiceId: DE_VOICE }));
  const en = await computeCacheKey(baseCanonical({ language: "en", voiceId: EN_VOICE }));
  assertNotEquals(de, en);
});

Deno.test("different speed produces a different key", async () => {
  const a = await computeCacheKey(baseCanonical({ speed: 0.9 }));
  const b = await computeCacheKey(baseCanonical({ speed: 1.0 }));
  assertNotEquals(a, b);
});

Deno.test("different model id produces a different key", async () => {
  const a = await computeCacheKey(baseCanonical({ modelId: "eleven_multilingual_v2" }));
  const b = await computeCacheKey(baseCanonical({ modelId: "eleven_flash_v2_5" }));
  assertNotEquals(a, b);
});

Deno.test("other voice settings (stability/style/etc.) change the key", async () => {
  const base = await computeCacheKey(baseCanonical());
  assertNotEquals(base, await computeCacheKey(baseCanonical({ stability: 0.6 })));
  assertNotEquals(base, await computeCacheKey(baseCanonical({ similarityBoost: 0.75 })));
  assertNotEquals(base, await computeCacheKey(baseCanonical({ style: 0.2 })));
  assertNotEquals(base, await computeCacheKey(baseCanonical({ speakerBoost: false })));
  assertNotEquals(base, await computeCacheKey(baseCanonical({ pronunciationDictionaryIds: ["dict-v1"] })));
});

Deno.test("punctuation differences are preserved and change the key", async () => {
  assertEquals(normalizeText("Wie geht's?"), "Wie geht's?"); // punctuation kept
  const q = await computeCacheKey(baseCanonical({ text: normalizeText("Wie geht es dir?") }));
  const p = await computeCacheKey(baseCanonical({ text: normalizeText("Wie geht es dir.") }));
  assertNotEquals(q, p);
});

Deno.test("casing is preserved (not lowercased) and changes the key", async () => {
  assertEquals(normalizeText("Der Hund"), "Der Hund");
  const a = await computeCacheKey(baseCanonical({ text: normalizeText("Der Hund") }));
  const b = await computeCacheKey(baseCanonical({ text: normalizeText("der hund") }));
  assertNotEquals(a, b);
});

Deno.test("repeated whitespace normalizes to the same key", async () => {
  assertEquals(normalizeText("  Hallo   \n  Welt.  "), "Hallo Welt.");
  const a = await computeCacheKey(baseCanonical({ text: normalizeText("Hallo   Welt.") }));
  const b = await computeCacheKey(baseCanonical({ text: normalizeText("  Hallo Welt.  ") }));
  assertEquals(a, b);
});

// ---- failure / edge behavior ---------------------------------------------

Deno.test("missing storage object causes regeneration and repair", async () => {
  const fake = new Fake();
  const p = await paramsFor(baseCanonical());
  // A metadata row exists but the object was lost.
  fake.records.set(p.cacheKey, {
    cache_key: p.cacheKey, text_hash: p.textHash, language: "de", voice_id: p.voiceId,
    model_id: p.modelId, storage_path: p.storagePath, mime_type: "audio/mpeg", byte_size: 4,
    expires_at: null, hit_count: 5,
  });
  const r = await serveCachedTts(p, fake.deps(p.voiceId));
  assertEquals(r.cache, "MISS");        // had to regenerate
  assertEquals(fake.elCalls, 1);
  assert(fake.storage.has(p.storagePath)); // object restored
  assert(fake.logs.some((l) => l.includes("stale record repair")) || fake.records.get(p.cacheKey)!.hit_count === 0);
});

Deno.test("cache database failure does not stop speech generation", async () => {
  const fake = new Fake();
  fake.lookupThrows = true;
  const p = await paramsFor(baseCanonical());
  const r = await serveCachedTts(p, fake.deps(p.voiceId));
  assertEquals(r.cache, "MISS");
  assert(r.bytes && r.bytes.length > 0);
  assertEquals(fake.elCalls, 1);
  assert(fake.logs.some((l) => l.includes("lookup failed")));
});

Deno.test("storage upload failure still returns generated audio", async () => {
  const fake = new Fake();
  fake.uploadFails = true;
  const p = await paramsFor(baseCanonical());
  const r = await serveCachedTts(p, fake.deps(p.voiceId));
  assertEquals(r.cache, "MISS");
  assert(r.bytes && r.bytes.length > 0);
  assertEquals(fake.records.size, 0); // nothing persisted
  assert(fake.logs.some((l) => l.includes("upload failed")));
});

Deno.test("voice fallback audio is returned but not cached", async () => {
  const fake = new Fake();
  fake.usedVoiceId = EN_VOICE; // DE was keyed, EN actually produced the audio
  const p = await paramsFor(baseCanonical({ voiceId: DE_VOICE }));
  const r = await serveCachedTts(p, fake.deps(DE_VOICE));
  assertEquals(r.cache, "MISS");
  assert(r.bytes && r.bytes.length > 0);
  assertEquals(fake.records.size, 0); // not poisoned with mismatched-voice audio
});

Deno.test("ElevenLabs failure surfaces as synthFailed (frontend fallback preserved)", async () => {
  const fake = new Fake();
  fake.synthOk = false;
  const p = await paramsFor(baseCanonical());
  const r = await serveCachedTts(p, fake.deps(p.voiceId));
  assert(r.synthFailed);
  assertEquals(r.status, 502);
  assertEquals(fake.records.size, 0);
});

Deno.test("concurrent identical requests do not create duplicate metadata", async () => {
  const fake = new Fake();
  const p = await paramsFor(baseCanonical());
  const [a, b] = await Promise.all([
    serveCachedTts(p, fake.deps(p.voiceId)),
    serveCachedTts(p, fake.deps(p.voiceId)),
  ]);
  assert(a.bytes && b.bytes);
  assertEquals(fake.records.size, 1);          // unique constraint held
  assertEquals(fake.storage.size, 1);          // same deterministic path, no orphan
});

Deno.test("no secrets appear in keys, storage paths, or logs", async () => {
  const fake = new Fake();
  const p = await paramsFor(baseCanonical());
  await serveCachedTts(p, fake.deps(p.voiceId));
  // Key is a pure SHA-256 hex; path is language/voice/key.mp3 — no secrets.
  assert(/^[a-f0-9]{64}$/.test(p.cacheKey));
  assert(/^(de|en)\/[A-Za-z0-9_-]+\/[a-f0-9]{64}\.mp3$/.test(p.storagePath));
  const all = fake.logs.join("\n");
  assert(!/xi-api-key|sk-ant|authorization|bearer/i.test(all));
});
