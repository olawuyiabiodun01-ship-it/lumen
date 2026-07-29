// Pure billing / entitlement logic for LUMEN's subscription gate.
//
// Same philosophy as lang.ts / tts_cache.ts / lesson.ts: deterministic and
// dependency-free, so the security-critical decisions (is this user allowed in?
// should this signup get a free trial?) can be unit-tested without Stripe or a
// live Supabase project. The Stripe/DB wiring lives in the edge functions.

// The subscription states we care about. Mirrors Stripe's `status` values plus
// a local "none" for users who have never subscribed.
export type SubStatus =
  | "trialing" | "active" | "past_due" | "canceled"
  | "unpaid" | "incomplete" | "incomplete_expired" | "none";

export interface SubscriptionRow {
  status: string | null;
  current_period_end: string | null; // ISO timestamp
  cancel_at_period_end?: boolean;
}

// The frontend routes on `state`; the backend gates on `entitled`.
export type EntitlementState = "active" | "trialing" | "grace" | "expired" | "none";
export interface EntitlementResult {
  entitled: boolean;
  state: EntitlementState;
}

// Dunning grace: how long past `current_period_end` a `past_due` subscription
// keeps access while Stripe retries the card. Keeps a temporary card failure
// from locking a paying customer out instantly.
export const GRACE_DAYS = 3;

// The single source of truth for "is this subscription currently valid?".
// `now` is injected so it is fully deterministic to test.
export function isEntitled(
  sub: SubscriptionRow | null | undefined,
  now: Date,
  graceDays = GRACE_DAYS,
): EntitlementResult {
  if (!sub || !sub.status) return { entitled: false, state: "none" };
  const status = String(sub.status);
  const periodEnd = sub.current_period_end ? new Date(sub.current_period_end) : null;
  const periodValid = periodEnd ? now.getTime() <= periodEnd.getTime() : true;

  if (status === "trialing") {
    return periodValid ? { entitled: true, state: "trialing" } : { entitled: false, state: "expired" };
  }
  if (status === "active") {
    return periodValid ? { entitled: true, state: "active" } : { entitled: false, state: "expired" };
  }
  if (status === "past_due") {
    // Access continues until period_end + grace, then it's cut off.
    const graceUntil = (periodEnd ? periodEnd.getTime() : now.getTime()) + graceDays * 86400000;
    return now.getTime() <= graceUntil
      ? { entitled: true, state: "grace" }
      : { entitled: false, state: "expired" };
  }
  // canceled / unpaid / incomplete_expired → they had (or attempted) a sub that ended.
  if (status === "canceled" || status === "unpaid" || status === "incomplete_expired") {
    return { entitled: false, state: "expired" };
  }
  // incomplete (checkout not finished) or anything unknown → treat as no access.
  return { entitled: false, state: "none" };
}

// Normalize an email so trivial variants collapse to one identity, defeating the
// cheapest trial-farming tricks: `me+anything@x` and (for Gmail) `m.e@`.
export function normalizeEmail(email: string): string {
  const e = (email || "").trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0) return e;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);

  const plus = local.indexOf("+");
  if (plus !== -1) local = local.slice(0, plus);

  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replace(/\./g, "");

  return local + "@" + domain;
}

// SHA-256 hex of a namespaced value. We store only these hashes in `trial_grants`
// — never the raw card fingerprint or raw email — so the abuse ledger holds no
// reversible PII. The prefix is domain separation, not a secret.
export async function hashSignal(value: string): Promise<string> {
  const data = new TextEncoder().encode("lumen-trial-v1:" + value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Decide whether a NEW subscription should include a free trial. A returning
// card fingerprint OR normalized email means "no free trial" — they can still
// subscribe, they just get charged immediately instead of farming another trial.
//
// Note on timing: at Checkout-session creation we only know the email
// (fingerprintSeen=false there); the card fingerprint is only known once Stripe
// has the payment method, so the webhook re-runs this with the real fingerprint
// and revokes a just-granted trial if it turns out the card was seen before.
export interface TrialDecision {
  grantTrial: boolean;
  reason: "eligible" | "fingerprint_seen" | "email_seen";
}
export function decideTrial(opts: { fingerprintSeen: boolean; emailSeen: boolean }): TrialDecision {
  if (opts.fingerprintSeen) return { grantTrial: false, reason: "fingerprint_seen" };
  if (opts.emailSeen) return { grantTrial: false, reason: "email_seen" };
  return { grantTrial: true, reason: "eligible" };
}
