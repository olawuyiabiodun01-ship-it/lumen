// Pure, dependency-free language helpers for Lumen's TTS voice routing.
// Kept in their own module so they can be unit-tested without booting the
// Edge Function's HTTP server (see lang.test.ts).

// Lightweight per-chunk language detector. Lumen deliberately mixes German and
// English inside one reply (German correction, English explanation, German
// continuation), and the frontend sends one sentence at a time — so we decide
// per chunk which voice should speak it. Ties break toward German: this is a
// German-first app and the target language should win ambiguous cases.
export function isGerman(text: string): boolean {
  const t = (text || "").toLowerCase();
  // Hard signal: letters that only appear in German here.
  if (/[äöüß]/.test(t)) return true;
  const de = (t.match(
    /\b(der|die|das|und|ist|nicht|ein|eine|einen|ich|du|wir|ihr|sie|mit|auf|für|dass|wie|was|wenn|aber|sehr|gut|ja|nein|kein|keine|mein|dein|noch|schon|auch|immer|heute|morgen|danke|bitte|hallo|tschüss|genau|richtig|falsch|weil|oder|von|im|am|zum|zur)\b/g,
  ) || []).length;
  const en = (t.match(
    /\b(the|and|is|not|a|an|i|you|we|they|with|on|for|that|how|what|if|but|very|good|yes|no|your|my|still|already|also|always|today|tomorrow|thanks|please|hello|bye|right|wrong|because|or|of|in|at)\b/g,
  ) || []).length;
  return de >= en;
}

// Resolve whether a chunk should be spoken by the German voice. Explicit
// language metadata from the caller ALWAYS takes priority; the heuristic is
// only the fallback when no valid hint is supplied.
export function resolveGerman(text: string, explicitLang?: string): boolean {
  const l = (explicitLang || "").toLowerCase().slice(0, 2);
  if (l === "de") return true;
  if (l === "en") return false;
  return isGerman(text);
}
