// Persistent TTS audio cache — pure, dependency-free core.
//
// Everything here is deterministic and side-effect-free (key derivation) or
// dependency-injected (the orchestrator), so it can be unit-tested without a
// live Supabase project or ElevenLabs key. The real Supabase Storage / Postgres
// wiring lives in index.ts and is passed in as `TtsCacheDeps`.

// The exact set of inputs that can change the generated audio. The cache key is
// a SHA-256 over a canonical (sorted-key) JSON of this — never over text alone.
export interface CanonicalTtsInput {
  text: string; // normalized, but NOT lowercased — casing/punctuation affect prosody
  language: "de" | "en";
  voiceId: string;
  modelId: string;
  speed: number;
  stability: number;
  similarityBoost: number;
  style: number;
  speakerBoost: boolean;
  pronunciationDictionaryIds: string[];
}

// Normalize text safely for keying and synthesis:
//  - collapse any run of whitespace (spaces, tabs, newlines) to a single space
//  - trim the ends
//  - preserve punctuation AND capitalization (both change pronunciation/prosody)
export function normalizeText(text: string): string {
  return (text || "").replace(/\s+/g, " ").trim();
}

// Deterministic JSON: object keys sorted recursively, array order preserved
// (dictionary application order can matter, so it is significant to the key).
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort()
    .map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k]))
    .join(",") + "}";
}

export function canonicalize(input: CanonicalTtsInput): string {
  return stableStringify(input);
}

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function computeCacheKey(input: CanonicalTtsInput): Promise<string> {
  return sha256Hex(canonicalize(input));
}

export function textHash(normalizedText: string): Promise<string> {
  return sha256Hex(normalizedText);
}

// Deterministic, non-enumerable object path, e.g. de/<voice-id>/<cache-key>.mp3
export function storagePath(language: string, voiceId: string, cacheKey: string): string {
  return `${language}/${voiceId}/${cacheKey}.mp3`;
}

// ---- Orchestrator -------------------------------------------------------

export interface CacheRecord {
  cache_key: string;
  storage_path: string;
  mime_type: string;
}

export interface SynthResult {
  ok: boolean;
  status: number;
  bytes?: Uint8Array;
  usedVoiceId?: string; // which voice actually produced the audio (fallbacks differ)
  errorText?: string;
}

export interface InsertFields {
  cache_key: string;
  text_hash: string;
  language: "de" | "en";
  voice_id: string;
  model_id: string;
  storage_path: string;
  mime_type: string;
  byte_size: number;
  expires_at: string | null;
}

export interface TtsCacheDeps {
  lookup: (cacheKey: string) => Promise<CacheRecord | null>;
  download: (storagePath: string) => Promise<Uint8Array | null>;
  touch: (cacheKey: string) => Promise<void>;
  synthesize: () => Promise<SynthResult>;
  upload: (storagePath: string, bytes: Uint8Array, mime: string) => Promise<boolean>;
  insertRecord: (rec: InsertFields) => Promise<"inserted" | "conflict">;
  deleteStale: (cacheKey: string, storagePath: string) => Promise<void>;
  logError: (msg: string, err: unknown) => void;
}

export interface TtsCacheParams {
  cacheKey: string;
  storagePath: string;
  textHash: string;
  language: "de" | "en";
  voiceId: string; // the voice the cache key was computed for
  modelId: string;
  mime: string;
  expiresAt: string | null;
}

export interface TtsCacheResult {
  bytes?: Uint8Array;
  mime: string;
  cache: "HIT" | "MISS";
  synthFailed?: boolean;
  status?: number;
  errorText?: string;
}

// Full runtime flow for one TTS request. Cache problems never break speech:
// any DB/storage failure degrades to a normal ElevenLabs generation.
export async function serveCachedTts(
  p: TtsCacheParams,
  deps: TtsCacheDeps,
): Promise<TtsCacheResult> {
  // 1. Look the key up. A lookup failure must not stop TTS — treat as a miss.
  let record: CacheRecord | null = null;
  try {
    record = await deps.lookup(p.cacheKey);
  } catch (e) {
    deps.logError("cache lookup failed", e);
    record = null;
  }

  // 2. Hit: confirm the object still exists, then replay it without calling EL.
  if (record) {
    let bytes: Uint8Array | null = null;
    try {
      bytes = await deps.download(record.storage_path);
    } catch (e) {
      deps.logError("cache download failed", e);
      bytes = null;
    }
    if (bytes && bytes.length > 0) {
      deps.touch(p.cacheKey).catch((e) => deps.logError("cache touch failed", e));
      return { bytes, mime: record.mime_type, cache: "HIT" };
    }
    // Row exists but the object is gone → repair the stale record, then regenerate.
    try {
      await deps.deleteStale(p.cacheKey, record.storage_path);
    } catch (e) {
      deps.logError("stale record repair failed", e);
    }
  }

  // 3. Miss: synthesize exactly once.
  const synth = await deps.synthesize();
  if (!synth.ok || !synth.bytes) {
    // Let the caller preserve the existing EL-failure → browser-TTS fallback.
    return { mime: p.mime, cache: "MISS", synthFailed: true, status: synth.status, errorText: synth.errorText };
  }
  const bytes = synth.bytes;

  // Only cache audio that matches the keyed voice. If a voice fallback kicked in
  // (e.g. the German voice was unavailable), the bytes don't correspond to this
  // key — return them uncached rather than poisoning the cache.
  if (synth.usedVoiceId && synth.usedVoiceId !== p.voiceId) {
    return { bytes, mime: p.mime, cache: "MISS" };
  }

  // 4. Best-effort persist. An upload or insert failure still returns the audio.
  let uploaded = false;
  try {
    uploaded = await deps.upload(p.storagePath, bytes, p.mime);
  } catch (e) {
    deps.logError("cache upload threw", e);
    uploaded = false;
  }

  if (!uploaded) {
    deps.logError("cache upload failed", "returning generated audio uncached");
    return { bytes, mime: p.mime, cache: "MISS" };
  }

  {
    try {
      // The storage path is deterministic from the key, so a concurrent winner
      // wrote the SAME object — a "conflict" here means no duplicate row and no
      // orphaned object to clean up. We simply reuse the existing record.
      await deps.insertRecord({
        cache_key: p.cacheKey,
        text_hash: p.textHash,
        language: p.language,
        voice_id: p.voiceId,
        model_id: p.modelId,
        storage_path: p.storagePath,
        mime_type: p.mime,
        byte_size: bytes.length,
        expires_at: p.expiresAt,
      });
    } catch (e) {
      deps.logError("cache insert failed", e);
    }
  }

  return { bytes, mime: p.mime, cache: "MISS" };
}
