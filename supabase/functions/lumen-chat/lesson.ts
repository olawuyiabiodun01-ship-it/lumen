// Pure, dependency-free logic for the Daily German Lesson feature.
//
// Same philosophy as lang.ts / tts_cache.ts: everything here is deterministic
// and side-effect-free, so word selection, spaced-repetition scheduling, the
// content-generation prompt, and JSON validation can all be unit-tested without
// a live Supabase project or Anthropic key. The DB wiring lives in index.ts.

export type LessonType = "word_of_day";

// A curriculum row (the curated ordering spine). Only the fields selection needs.
export interface CurriculumRow {
  id: string;
  seq: number;
  word: string;
  lemma: string;
  part_of_speech: string;
  cefr_level: string;
  category: string | null;
}

// A user's progress/spaced-repetition state for one word.
export interface ProgressRow {
  curriculum_id: string;
  status: "learning" | "difficult" | "mastered";
  pronunciation_accuracy: number;
  grammar_accuracy: number;
  vocab_recall: number;
  speaking_confidence: number;
  times_reviewed: number;
  times_forgotten: number;
  ease: number;
  interval_days: number;
  next_review_at: string | null; // 'YYYY-MM-DD'
  last_reviewed_at: string | null; // ISO timestamp
}

export interface Selection {
  curriculumId: string;
  isReview: boolean;
}

// ---- date helpers (UTC-based so they never drift with the server timezone) --

function parseISODate(d: string): number {
  // Accepts 'YYYY-MM-DD' (or a full ISO string) and returns a UTC day number.
  const [y, m, day] = d.slice(0, 10).split("-").map((n) => parseInt(n, 10));
  return Date.UTC(y, (m || 1) - 1, day || 1);
}

export function addDays(dateISO: string, n: number): string {
  const t = parseISODate(dateISO) + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

function isDue(nextReviewAt: string | null, today: string): boolean {
  if (!nextReviewAt) return false;
  return parseISODate(nextReviewAt) <= parseISODate(today);
}

// ---- word selection --------------------------------------------------------

// Choose the next word to teach. Never random and always CEFR-building:
//   1. Due, non-mastered reviews first (earliest next_review_at) — spaced
//      repetition brings struggling words back.
//   2. A word introduced on an earlier day but never actually scored — resurface
//      it before starting a new one, so an un-practiced lesson comes back instead
//      of being skipped.
//   3. Otherwise the lowest-`seq` word the learner has never seen — steady
//      forward progress through the curriculum.
//   4. Otherwise (everything seen, nothing due) the least-recently-reviewed
//      word, preferring non-mastered ones — keeps older words warm.
// `curriculum` MUST be the active rows; `progress` is the user's rows.
export function selectNextCurriculumId(
  curriculum: CurriculumRow[],
  progress: ProgressRow[],
  today: string,
  excludeId?: string,
): Selection | null {
  if (!curriculum.length) return null;
  const valid = new Set(curriculum.map((c) => c.id));
  const byId = new Map(progress.map((p) => [p.curriculum_id, p]));
  // `excludeId` lets "advance to next" skip the word the learner just finished,
  // so it is never immediately re-served.
  const keep = (id: string) => id !== excludeId;

  // 1. Due reviews (only for words still in the active curriculum).
  const due = progress
    .filter((p) => keep(p.curriculum_id) && valid.has(p.curriculum_id) && p.status !== "mastered" && isDue(p.next_review_at, today))
    .sort((a, b) => parseISODate(a.next_review_at!) - parseISODate(b.next_review_at!));
  if (due.length) return { curriculumId: due[0].curriculum_id, isReview: true };

  // 2. Pending: seen before but never scored (times_reviewed === 0). Bring it
  //    back — lowest seq first — rather than advancing to an unseen word.
  const pending = curriculum
    .filter((c) => { const p = byId.get(c.id); return keep(c.id) && p !== undefined && p.times_reviewed === 0; })
    .sort((a, b) => a.seq - b.seq);
  if (pending.length) return { curriculumId: pending[0].id, isReview: false };

  // 3. Lowest-seq unseen word.
  const unseen = curriculum
    .filter((c) => keep(c.id) && !byId.has(c.id))
    .sort((a, b) => a.seq - b.seq);
  if (unseen.length) return { curriculumId: unseen[0].id, isReview: false };

  // 4. Fallback: everything seen and scored, nothing due — revisit the stalest
  //    word, preferring words not yet mastered.
  const rank = (p: ProgressRow) =>
    (p.status === "mastered" ? 1e15 : 0) +
    (p.last_reviewed_at ? parseISODate(p.last_reviewed_at) : 0);
  const stalest = [...progress]
    .filter((p) => keep(p.curriculum_id) && valid.has(p.curriculum_id))
    .sort((a, b) => rank(a) - rank(b))[0];
  return stalest ? { curriculumId: stalest.curriculum_id, isReview: true } : null;
}

// ---- spaced repetition -----------------------------------------------------

export interface ReviewScores {
  quiz?: number;          // 0..1
  pronunciation?: number; // 0..1
  grammar?: number;       // 0..1
  conversation?: number;  // 0..1
}

export interface UpdatedProgress {
  status: "learning" | "difficult" | "mastered";
  pronunciation_accuracy: number;
  grammar_accuracy: number;
  vocab_recall: number;
  speaking_confidence: number;
  times_reviewed: number;
  times_forgotten: number;
  ease: number;
  interval_days: number;
  next_review_at: string;
  overall: number;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const round2 = (n: number) => Math.round(n * 100) / 100;

// Weighted overall score across whichever dimensions were provided (weights are
// renormalized over the present ones, so a missing dimension doesn't drag the
// score toward zero).
export function computeOverall(s: ReviewScores): number {
  const parts: [number | undefined, number][] = [
    [s.quiz, 0.35],
    [s.pronunciation, 0.25],
    [s.grammar, 0.25],
    [s.conversation, 0.15],
  ];
  let sum = 0, w = 0;
  for (const [v, weight] of parts) {
    if (typeof v === "number" && !Number.isNaN(v)) { sum += clamp01(v) * weight; w += weight; }
  }
  return w === 0 ? 0 : round2(sum / w);
}

// Blend a freshly measured score into a running accuracy metric. The very first
// measurement is taken as-is; later ones are a weighted rolling average so a
// single bad day doesn't erase a long good history (and vice-versa).
function roll(prev: number, next: number | undefined, firstTime: boolean): number {
  if (typeof next !== "number" || Number.isNaN(next)) return round2(clamp01(prev));
  return firstTime ? round2(clamp01(next)) : round2(clamp01(prev * 0.6 + next * 0.4));
}

// Update a word's progress after one lesson. Encodes the mastery rules:
//   - poor (<0.6): mark 'difficult', count a forget, review TOMORROW.
//   - good (>=0.8): grow the interval; mark 'mastered' ONLY after >=3 reviews
//     with strong, consistent accuracy — so a word is never mastered after one
//     day.
//   - middling: stay in 'learning', short interval.
export function scheduleReview(
  prev: ProgressRow,
  scores: ReviewScores,
  today: string,
): UpdatedProgress {
  const firstTime = prev.times_reviewed === 0;
  const overall = computeOverall(scores);

  const pronunciation_accuracy = roll(prev.pronunciation_accuracy, scores.pronunciation, firstTime);
  const grammar_accuracy = roll(prev.grammar_accuracy, scores.grammar, firstTime);
  const vocab_recall = roll(prev.vocab_recall, scores.quiz, firstTime);
  const speaking_confidence = roll(
    prev.speaking_confidence,
    scores.conversation ?? scores.pronunciation,
    firstTime,
  );

  const times_reviewed = prev.times_reviewed + 1;
  let times_forgotten = prev.times_forgotten;
  let ease = prev.ease;
  let interval_days: number;
  let status: UpdatedProgress["status"];

  if (overall < 0.6) {
    // Struggling — bring it back tomorrow and flag it difficult.
    status = "difficult";
    times_forgotten += 1;
    ease = Math.max(1.3, round2(prev.ease - 0.2));
    interval_days = 1;
  } else if (overall < 0.8) {
    // Getting there — modest growth.
    status = prev.status === "mastered" ? "mastered" : "learning";
    interval_days = prev.interval_days <= 1 ? 2 : Math.round(prev.interval_days * 1.3);
  } else {
    // Strong — grow the interval SM-2 style.
    ease = Math.min(2.8, round2(prev.ease + 0.1));
    interval_days = prev.interval_days <= 0 ? 2 : Math.round(prev.interval_days * ease);
    const consistent = pronunciation_accuracy >= 0.85 && grammar_accuracy >= 0.85 && vocab_recall >= 0.85;
    // Mastery is earned over time, never on the first day.
    status = times_reviewed >= 3 && overall >= 0.9 && consistent ? "mastered" : "learning";
  }

  return {
    status,
    pronunciation_accuracy,
    grammar_accuracy,
    vocab_recall,
    speaking_confidence,
    times_reviewed,
    times_forgotten,
    ease,
    interval_days,
    next_review_at: addDays(today, interval_days),
    overall,
  };
}

// Sensible defaults for a word the learner has never seen, so scheduleReview and
// selection can treat "no row yet" uniformly.
export function defaultProgress(curriculumId: string): ProgressRow {
  return {
    curriculum_id: curriculumId,
    status: "learning",
    pronunciation_accuracy: 0,
    grammar_accuracy: 0,
    vocab_recall: 0,
    speaking_confidence: 0,
    times_reviewed: 0,
    times_forgotten: 0,
    ease: 2.3,
    interval_days: 0,
    next_review_at: null,
    last_reviewed_at: null,
  };
}

// ---- content generation ----------------------------------------------------

// Build the Claude prompt that generates one word's rich lesson as STRICT JSON.
// Switchable by lesson_type so future types reuse the same plumbing.
export function buildLessonContentPrompt(
  row: Pick<CurriculumRow, "word" | "lemma" | "part_of_speech" | "cefr_level" | "category">,
  lessonType: LessonType = "word_of_day",
): { system: string; user: string } {
  const system =
    "You are a meticulous German teacher and lexicographer. You output ONLY a single " +
    "JSON object — no prose, no markdown, no code fences. Every German example must be " +
    "correct, natural, and level-appropriate, with a faithful English translation. Use " +
    "real German orthography with correct umlauts (ä, ö, ü) and ß.";

  const schema = `{
  "word": string,                     // the headword, e.g. "gehen" or "das Haus"
  "translations": string[],           // English meanings, primary first; include alternatives
  "meaning": string,                  // one concise English gloss
  "ipa": string,                      // IPA pronunciation
  "part_of_speech": "verb"|"noun"|"adjective"|"adverb"|"other",
  "cefr_level": "A1"|"A2"|"B1"|"B2"|"C1"|"C2",
  "category": string,
  "conjugation": {                    // VERBS ONLY (else omit)
    "infinitive": string,
    "present": { "ich": string, "du": string, "er_sie_es": string, "wir": string, "ihr": string, "sie_Sie": string },
    "praeteritum": { "ich": string, "du": string, "er_sie_es": string, "wir": string, "ihr": string, "sie_Sie": string },
    "perfekt_example": string,        // e.g. "ich bin gegangen"
    "partizip_ii": string,
    "hilfsverb": "haben"|"sein",
    "imperative": { "du": string, "ihr": string, "Sie": string },
    "konjunktiv_ii": { "ich": string, "er_sie_es": string },
    "futur_i": { "ich": string },
    "futur_ii": string,               // optional; omit if not useful
    "passive": string                 // optional; omit if not applicable
  },
  "noun": {                           // NOUNS ONLY (else omit)
    "gender": "der"|"die"|"das", "article": string, "plural": string,
    "declension": { "nominative": string, "accusative": string, "dative": string, "genitive": string }
  },
  "adjective": {                      // ADJECTIVES ONLY (else omit)
    "comparative": string, "superlative": string,
    "predicative_example": string, "attributive_example": string
  },
  "grammar": {
    "transitivity": string,           // e.g. "transitive", "intransitive", "both"
    "separable": boolean, "reflexive": boolean,
    "cases": string[],                // e.g. ["Dative"] for helfen
    "fixed_prepositions": string[],
    "notes": string, "example": string
  },
  "examples": [ { "tense": string, "de": string, "en": string } ],   // 5-6, varied tenses
  "related": [ { "word": string, "meaning": string } ],              // 8-15 related words
  "synonyms": string[],
  "opposites": string[],
  "collocations": string[],           // common expressions, e.g. "nach Hause gehen"
  "prepositions": [ { "form": string, "usage": string, "example": string } ],
  "cases": [ { "case": string, "explanation": string, "example": string } ],
  "common_mistakes": [ { "wrong": string, "right": string, "why": string } ],
  "reading": { "title": string, "de": string, "en": string },   // a 3-6 sentence passage OR mini-dialogue that naturally uses the word, plus a faithful English translation
  "grammar_explainer": string,   // 2-4 sentences of plain-English, textbook-style explanation of the key grammar point this word illustrates, using the word as the example
  "quiz": [ { "type": "mcq"|"fill"|"correct"|"translate"|"listen", "question": string, "options": string[], "answer": string, "explanation": string } ],
  "exercises": [                 // a graded workbook of 6-8 items, mixed types (below). Keep them level-appropriate.
    { "type": "fill_blank", "prompt": string, "answer": string, "hint": string },        // prompt contains a ___ blank; answer fills it
    { "type": "reorder", "prompt": string, "words": string[], "answer": string },         // words = the correct sentence's tokens in SCRAMBLED order; answer = the correct sentence
    { "type": "match", "prompt": string, "pairs": [ { "de": string, "en": string } ] },   // 3-5 German↔English pairs to match
    { "type": "conjugate", "prompt": string, "answer": string },                          // e.g. prompt "ich ___ (gehen)"; answer "gehe"
    { "type": "translate", "prompt": string, "answer": string }                           // prompt = English sentence; answer = its German translation
  ]
}`;

  const user =
    `Create a rich, textbook-chapter lesson as JSON for the German ${row.part_of_speech} "${row.word}" ` +
    `(lemma "${row.lemma}", level ${row.cefr_level}, topic "${row.category ?? ""}").\n\n` +
    `Include ONLY the sections that fit the part of speech: use "conjugation" for verbs, ` +
    `"noun" for nouns, "adjective" for adjectives; omit the ones that don't apply. Make it feel ` +
    `like a real German coursebook chapter: a short "reading" passage or dialogue that uses the word ` +
    `in context, a plain-English "grammar_explainer" for the key point, 5-6 worked "examples" across ` +
    `tenses, 8-15 "related" words, a 5-10 item "quiz", and a 6-8 item "exercises" workbook mixing ` +
    `fill_blank, reorder, match, conjugate, and translate. Every "mcq" quiz item must include an ` +
    `"options" array whose "answer" is one of the options; every exercise must include its "answer" ` +
    `(match uses "pairs"). Keep all German correct, natural, and at the ${row.cefr_level} level.\n\n` +
    `Return ONLY this JSON shape:\n${schema}`;

  return { system, user };
}

// Extract and validate the lesson JSON from a raw model reply. Tolerates stray
// prose or code fences by slicing the outermost object. Returns null if the
// result is not usable, so the caller can retry or fall back instead of caching
// garbage.
// deno-lint-ignore no-explicit-any
export function parseLessonContent(rawText: string): Record<string, any> | null {
  if (!rawText) return null;
  let text = rawText.trim();
  // Drop code fences if the model added them despite instructions.
  text = text.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  // deno-lint-ignore no-explicit-any
  let obj: any;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  // Minimum viable lesson: a headword, a meaning, at least one example and quiz item.
  const ok =
    typeof obj.word === "string" && obj.word.trim() !== "" &&
    (typeof obj.meaning === "string" || Array.isArray(obj.translations)) &&
    Array.isArray(obj.examples) && obj.examples.length > 0 &&
    Array.isArray(obj.quiz) && obj.quiz.length > 0;
  return ok ? obj : null;
}
