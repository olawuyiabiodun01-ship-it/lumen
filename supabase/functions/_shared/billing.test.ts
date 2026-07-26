// Tests for the pure billing/entitlement logic.
// Run:  deno test supabase/functions/_shared/billing.test.ts
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  decideTrial,
  GRACE_DAYS,
  hashSignal,
  isEntitled,
  normalizeEmail,
  type SubscriptionRow,
} from "./billing.ts";

const NOW = new Date("2026-07-27T12:00:00Z");
const future = (days: number) => new Date(NOW.getTime() + days * 86400000).toISOString();
const past = (days: number) => new Date(NOW.getTime() - days * 86400000).toISOString();
const sub = (over: Partial<SubscriptionRow>): SubscriptionRow => ({
  status: "active", current_period_end: future(20), ...over,
});

// ---- entitlement ----------------------------------------------------------

Deno.test("active and trialing within the period are entitled", () => {
  assertEquals(isEntitled(sub({ status: "active" }), NOW).entitled, true);
  assertEquals(isEntitled(sub({ status: "trialing" }), NOW), { entitled: true, state: "trialing" });
});

Deno.test("no subscription row is not entitled (state none)", () => {
  assertEquals(isEntitled(null, NOW), { entitled: false, state: "none" });
  assertEquals(isEntitled({ status: null, current_period_end: null }, NOW), { entitled: false, state: "none" });
});

Deno.test("canceled / unpaid are denied as expired", () => {
  assertEquals(isEntitled(sub({ status: "canceled" }), NOW), { entitled: false, state: "expired" });
  assertEquals(isEntitled(sub({ status: "unpaid" }), NOW), { entitled: false, state: "expired" });
});

Deno.test("active but period already ended is expired (real-time lapse)", () => {
  assertEquals(isEntitled(sub({ status: "active", current_period_end: past(1) }), NOW), { entitled: false, state: "expired" });
});

Deno.test("past_due keeps access during the grace window, then is cut off", () => {
  // period ended 1 day ago, grace is 3 days → still in grace
  assertEquals(isEntitled(sub({ status: "past_due", current_period_end: past(1) }), NOW), { entitled: true, state: "grace" });
  // period ended just under grace ago → in grace
  const justInside = isEntitled(sub({ status: "past_due", current_period_end: past(GRACE_DAYS - 0.5) }), NOW);
  assertEquals(justInside.entitled, true);
  // period ended beyond the grace window → expired
  assertEquals(isEntitled(sub({ status: "past_due", current_period_end: past(GRACE_DAYS + 1) }), NOW), { entitled: false, state: "expired" });
});

Deno.test("trial that has run out is expired", () => {
  assertEquals(isEntitled(sub({ status: "trialing", current_period_end: past(1) }), NOW), { entitled: false, state: "expired" });
});

// ---- email normalization --------------------------------------------------

Deno.test("normalizeEmail strips +tags and lowercases/trims", () => {
  assertEquals(normalizeEmail("  Me+lumen@Example.COM "), "me@example.com");
  assertEquals(normalizeEmail("first.last+x@company.io"), "first.last@company.io"); // dots kept for non-gmail
});

Deno.test("normalizeEmail collapses gmail dots and googlemail alias", () => {
  assertEquals(normalizeEmail("m.e.myself+trial@gmail.com"), "memyself@gmail.com");
  assertEquals(normalizeEmail("m.e.myself@googlemail.com"), "memyself@gmail.com");
});

Deno.test("two disguised gmails normalize to the same identity", () => {
  assertEquals(normalizeEmail("john.doe@gmail.com"), normalizeEmail("j.o.h.n.doe+free@googlemail.com"));
});

// ---- trial decision -------------------------------------------------------

Deno.test("a fresh card and email get the free trial", () => {
  assertEquals(decideTrial({ fingerprintSeen: false, emailSeen: false }), { grantTrial: true, reason: "eligible" });
});

Deno.test("a previously-seen card is denied a repeat trial (primary signal)", () => {
  assertEquals(decideTrial({ fingerprintSeen: true, emailSeen: false }), { grantTrial: false, reason: "fingerprint_seen" });
});

Deno.test("a previously-seen email is denied a repeat trial (secondary signal)", () => {
  assertEquals(decideTrial({ fingerprintSeen: false, emailSeen: true }), { grantTrial: false, reason: "email_seen" });
});

// ---- hashing --------------------------------------------------------------

Deno.test("hashSignal is a stable 64-char hex and hides the input", async () => {
  const h1 = await hashSignal("pm_fingerprint_abc");
  const h2 = await hashSignal("pm_fingerprint_abc");
  assertEquals(h1, h2);
  assert(/^[a-f0-9]{64}$/.test(h1));
  assert(!h1.includes("abc"));
  assert((await hashSignal("a")) !== (await hashSignal("b")));
});
