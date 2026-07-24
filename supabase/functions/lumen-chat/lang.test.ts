// Unit tests for Lumen's TTS language routing.
// Run:  deno test supabase/functions/lumen-chat/lang.test.ts
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { isGerman, resolveGerman } from "./lang.ts";

Deno.test("umlaut text is detected as German", () => {
  assert(isGerman("Ich möchte einen Kaffee für dich."));
  assert(isGerman("Das ist wunderschön!"));
});

Deno.test("umlaut-free German is detected via stopwords", () => {
  assert(isGerman("Das ist sehr gut und richtig."));
  assert(isGerman("Ich habe das nicht so gemeint."));
});

Deno.test("plain English is detected as English", () => {
  assert(!isGerman("Let me explain the mistake quickly."));
  assert(!isGerman("That is a very good question, you know."));
});

Deno.test("explicit lang=en overrides German-looking text", () => {
  assertEquals(resolveGerman("Ich möchte einen Kaffee", "en"), false);
});

Deno.test("explicit lang=de overrides English-looking text", () => {
  assertEquals(resolveGerman("hello there my friend", "de"), true);
});

Deno.test("explicit lang accepts region tags like de-DE / en-US", () => {
  assertEquals(resolveGerman("hello there", "de-DE"), true);
  assertEquals(resolveGerman("Ich bin hier", "en-US"), false);
});

Deno.test("no/invalid explicit lang falls back to the heuristic", () => {
  assertEquals(resolveGerman("Das ist sehr gut", undefined), true);
  assertEquals(resolveGerman("that is very good", ""), false);
  assertEquals(resolveGerman("Das ist sehr gut", "xx"), true);
});

Deno.test("ambiguous/empty ties break toward German (target language)", () => {
  assertEquals(isGerman(""), true);
});
