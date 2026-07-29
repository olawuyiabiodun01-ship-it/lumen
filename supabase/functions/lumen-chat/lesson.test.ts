// Tests for the pure Daily German Lesson logic.
// Run:  deno test supabase/functions/lumen-chat/lesson.test.ts
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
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

const TODAY = "2026-07-25";

function curriculum(): CurriculumRow[] {
  return [
    { id: "a", seq: 10, word: "sein", lemma: "sein", part_of_speech: "verb", cefr_level: "A1", category: "core" },
    { id: "b", seq: 20, word: "haben", lemma: "haben", part_of_speech: "verb", cefr_level: "A1", category: "core" },
    { id: "c", seq: 30, word: "gehen", lemma: "gehen", part_of_speech: "verb", cefr_level: "A1", category: "movement" },
  ];
}

function progressFor(id: string, over: Partial<ProgressRow> = {}): ProgressRow {
  return { ...defaultProgress(id), ...over };
}

// ---- selection ------------------------------------------------------------

Deno.test("first-ever selection is the lowest-seq unseen word, as a new lesson", () => {
  const sel = selectNextCurriculumId(curriculum(), [], TODAY);
  assertEquals(sel, { curriculumId: "a", isReview: false });
});

Deno.test("selection skips already-seen words to the next unseen by seq", () => {
  const progress = [progressFor("a", { times_reviewed: 1, next_review_at: "2026-08-01" })];
  const sel = selectNextCurriculumId(curriculum(), progress, TODAY);
  assertEquals(sel, { curriculumId: "b", isReview: false });
});

Deno.test("a word seen but never scored resurfaces instead of advancing", () => {
  // 'a' was introduced (has a progress row) but never scored (times_reviewed 0,
  // no next_review_at) — it should come back, not skip ahead to 'b'.
  const progress = [progressFor("a", { times_reviewed: 0, next_review_at: null })];
  const sel = selectNextCurriculumId(curriculum(), progress, TODAY);
  assertEquals(sel, { curriculumId: "a", isReview: false });
});

Deno.test("once a word is actually scored, selection advances to the next unseen", () => {
  const progress = [progressFor("a", { times_reviewed: 1, next_review_at: "2026-08-10" })];
  const sel = selectNextCurriculumId(curriculum(), progress, TODAY);
  assertEquals(sel, { curriculumId: "b", isReview: false });
});

Deno.test("a due review still outranks a pending un-scored word", () => {
  const progress = [
    progressFor("a", { times_reviewed: 0, next_review_at: null }),               // pending
    progressFor("b", { times_reviewed: 2, status: "difficult", next_review_at: TODAY }), // due
  ];
  const sel = selectNextCurriculumId(curriculum(), progress, TODAY);
  assertEquals(sel, { curriculumId: "b", isReview: true });
});

Deno.test("a due, non-mastered review wins over introducing a new word", () => {
  const progress = [
    progressFor("a", { times_reviewed: 1, status: "difficult", next_review_at: TODAY }),
  ];
  const sel = selectNextCurriculumId(curriculum(), progress, TODAY);
  assertEquals(sel, { curriculumId: "a", isReview: true });
});

Deno.test("the earliest-due review is chosen when several are due", () => {
  const progress = [
    progressFor("b", { times_reviewed: 2, status: "learning", next_review_at: "2026-07-24" }),
    progressFor("a", { times_reviewed: 2, status: "learning", next_review_at: "2026-07-20" }),
  ];
  const sel = selectNextCurriculumId(curriculum(), progress, TODAY);
  assertEquals(sel, { curriculumId: "a", isReview: true });
});

Deno.test("mastered words are never resurfaced as due reviews", () => {
  const progress = [
    progressFor("a", { times_reviewed: 5, status: "mastered", next_review_at: "2026-07-01" }),
  ];
  // 'a' is mastered and due, but should be skipped; next unseen 'b' is taught.
  const sel = selectNextCurriculumId(curriculum(), progress, TODAY);
  assertEquals(sel, { curriculumId: "b", isReview: false });
});

Deno.test("with everything seen and nothing due, the stalest word is revisited", () => {
  const progress = [
    progressFor("a", { times_reviewed: 3, status: "learning", next_review_at: "2026-09-01", last_reviewed_at: "2026-07-10T00:00:00Z" }),
    progressFor("b", { times_reviewed: 3, status: "learning", next_review_at: "2026-09-01", last_reviewed_at: "2026-07-01T00:00:00Z" }),
    progressFor("c", { times_reviewed: 3, status: "mastered", next_review_at: "2026-09-01", last_reviewed_at: "2026-06-01T00:00:00Z" }),
  ];
  const sel = selectNextCurriculumId(curriculum(), progress, TODAY);
  // 'c' is stalest but mastered → prefer the stalest non-mastered, 'b'.
  assertEquals(sel, { curriculumId: "b", isReview: true });
});

Deno.test("empty curriculum yields no selection", () => {
  assertEquals(selectNextCurriculumId([], [], TODAY), null);
});

Deno.test("excludeId skips the just-finished word when advancing", () => {
  // 'a' is unseen and would normally be first, but excluding it moves to 'b'.
  const sel = selectNextCurriculumId(curriculum(), [], TODAY, "a");
  assertEquals(sel, { curriculumId: "b", isReview: false });
});

// ---- spaced repetition ----------------------------------------------------

Deno.test("a word is never mastered after one day, even with a perfect score", () => {
  const up = scheduleReview(defaultProgress("a"), { quiz: 1, pronunciation: 1, grammar: 1, conversation: 1 }, TODAY);
  assertEquals(up.times_reviewed, 1);
  assert(up.status !== "mastered", "must not be mastered on the first review");
  assertEquals(up.status, "learning");
});

Deno.test("a poor score flags the word difficult and schedules it for tomorrow", () => {
  const up = scheduleReview(defaultProgress("a"), { quiz: 0.2, pronunciation: 0.3, grammar: 0.4 }, TODAY);
  assertEquals(up.status, "difficult");
  assertEquals(up.times_forgotten, 1);
  assertEquals(up.interval_days, 1);
  assertEquals(up.next_review_at, addDays(TODAY, 1));
  assert(up.next_review_at === "2026-07-26");
});

Deno.test("good scores grow the interval across repeated successful reviews", () => {
  let p = defaultProgress("a");
  const strong = { quiz: 0.95, pronunciation: 0.95, grammar: 0.95, conversation: 0.95 };
  const intervals: number[] = [];
  let today = TODAY;
  for (let i = 0; i < 4; i++) {
    const up = scheduleReview(p, strong, today);
    intervals.push(up.interval_days);
    p = { ...p, ...up, last_reviewed_at: today + "T00:00:00Z" };
    today = up.next_review_at;
  }
  // Strictly increasing interval after the first success.
  for (let i = 1; i < intervals.length; i++) {
    assert(intervals[i] > intervals[i - 1], `interval should grow: ${intervals}`);
  }
});

Deno.test("mastery is reachable after several strong, consistent reviews", () => {
  let p = defaultProgress("a");
  const strong = { quiz: 0.95, pronunciation: 0.95, grammar: 0.95, conversation: 0.95 };
  let status = p.status;
  let today = TODAY;
  for (let i = 0; i < 4; i++) {
    const up = scheduleReview(p, strong, today);
    status = up.status;
    p = { ...p, ...up, last_reviewed_at: today + "T00:00:00Z" };
    today = up.next_review_at;
  }
  assertEquals(status, "mastered");
});

Deno.test("computeOverall renormalizes across only the provided dimensions", () => {
  assertEquals(computeOverall({ quiz: 1 }), 1);          // single dimension → itself
  assertEquals(computeOverall({}), 0);                   // nothing provided
  const mixed = computeOverall({ quiz: 1, grammar: 0 }); // 0.35 vs 0.25 weights
  assert(mixed > 0.5 && mixed < 0.7);
});

// ---- content parsing ------------------------------------------------------

Deno.test("parseLessonContent accepts a valid object, even wrapped in fences/prose", () => {
  const raw = "Sure!\n```json\n" + JSON.stringify({
    word: "gehen", meaning: "to go", translations: ["to go", "to walk"],
    examples: [{ tense: "Present", de: "Ich gehe.", en: "I go." }],
    quiz: [{ type: "translate", question: "to go", answer: "gehen" }],
  }) + "\n```";
  const parsed = parseLessonContent(raw);
  assert(parsed !== null);
  assertEquals(parsed!.word, "gehen");
});

Deno.test("parseLessonContent rejects malformed or incomplete content", () => {
  assertEquals(parseLessonContent("not json at all"), null);
  assertEquals(parseLessonContent(JSON.stringify({ word: "gehen" })), null); // no examples/quiz
  assertEquals(parseLessonContent(""), null);
});

Deno.test("buildLessonContentPrompt asks for strict JSON and names the word", () => {
  const { system, user } = buildLessonContentPrompt(
    { word: "gehen", lemma: "gehen", part_of_speech: "verb", cefr_level: "A1", category: "movement" },
  );
  assert(/JSON/i.test(system));
  assert(user.includes("gehen"));
  assert(user.includes("conjugation"));
});
