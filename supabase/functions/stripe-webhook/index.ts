// stripe-webhook — the source of truth sync from Stripe into `subscriptions`,
// plus the card-fingerprint half of trial-abuse detection.
//
// Deploy:  supabase functions deploy stripe-webhook
// IMPORTANT: this endpoint is PUBLIC (Stripe calls it, no user JWT). It must be
// deployed with verify_jwt = false (see supabase/config.toml) and it verifies
// the Stripe SIGNATURE itself — that signature is what authenticates the caller.
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET (+ standard SUPABASE_*).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.7.0?target=deno&no-check";
import { hashSignal, normalizeEmail } from "../_shared/billing.ts";

const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY")!;
const STRIPE_WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// deno-lint-ignore no-explicit-any -- the ?no-check Stripe import ships without
// method types, so the client is typed loosely; calls are exercised at runtime.
const stripe: any = new Stripe(STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });
const cryptoProvider = Stripe.createSubtleCryptoProvider();
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const isoOrNull = (unixSeconds: number | null | undefined) =>
  unixSeconds ? new Date(unixSeconds * 1000).toISOString() : null;

// deno-lint-ignore no-explicit-any
async function resolveUserId(sub: any): Promise<string | null> {
  if (sub?.metadata?.user_id) return sub.metadata.user_id;
  // Fall back to the customer's metadata, then to an existing row by customer id.
  try {
    const customer = await stripe.customers.retrieve(sub.customer);
    // deno-lint-ignore no-explicit-any
    if ((customer as any)?.metadata?.user_id) return (customer as any).metadata.user_id;
  } catch { /* ignore */ }
  const { data } = await supabase
    .from("subscriptions").select("user_id").eq("stripe_customer_id", sub.customer).maybeSingle();
  return data?.user_id ?? null;
}

// Mirror a Stripe Subscription object into our table. Idempotent (upsert).
// deno-lint-ignore no-explicit-any
async function syncSubscription(sub: any, email?: string | null) {
  const userId = await resolveUserId(sub);
  if (!userId) { console.warn("[webhook] no user_id for subscription", sub.id); return; }
  const priceId = sub.items?.data?.[0]?.price?.id ?? null;
  await supabase.from("subscriptions").upsert({
    user_id: userId,
    email: (email || sub.customer_email || "").toLowerCase() || undefined,
    stripe_customer_id: sub.customer,
    stripe_subscription_id: sub.id,
    status: sub.status,
    plan: priceId,
    current_period_end: isoOrNull(sub.current_period_end),
    cancel_at_period_end: !!sub.cancel_at_period_end,
    trial_end: isoOrNull(sub.trial_end),
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id" });
}

// Best-effort card fingerprint for the subscription's payment method.
// deno-lint-ignore no-explicit-any
async function getCardFingerprint(sub: any): Promise<string | null> {
  try {
    let pm = sub.default_payment_method;
    if (!pm) {
      const customer = await stripe.customers.retrieve(sub.customer);
      // deno-lint-ignore no-explicit-any
      pm = (customer as any)?.invoice_settings?.default_payment_method;
    }
    if (!pm) return null;
    const pmObj = typeof pm === "string" ? await stripe.paymentMethods.retrieve(pm) : pm;
    // deno-lint-ignore no-explicit-any
    return (pmObj as any)?.card?.fingerprint ?? null;
  } catch { return null; }
}

// On a completed checkout: sync the subscription, record the trial ledger, and
// revoke the trial if the CARD was already used for a trial before (the email
// signal was already enforced at checkout-session creation).
// deno-lint-ignore no-explicit-any
async function handleCheckoutCompleted(session: any) {
  if (!session.subscription) return; // not a subscription checkout
  const sub = await stripe.subscriptions.retrieve(session.subscription, {
    expand: ["default_payment_method"],
  });
  const email = session.customer_details?.email || session.customer_email || null;
  await syncSubscription(sub, email);

  const fingerprint = await getCardFingerprint(sub);
  const fpHash = fingerprint ? await hashSignal(fingerprint) : null;
  const emailHash = email ? await hashSignal(normalizeEmail(email)) : null;

  // Was this exact card seen granting a trial before?
  let fingerprintSeenBefore = false;
  if (fpHash) {
    const { data } = await supabase
      .from("trial_grants").select("id").eq("card_fingerprint_hash", fpHash).maybeSingle();
    fingerprintSeenBefore = !!data;
  }

  // Record this grant (ignore duplicates via unique indexes → idempotent).
  if (emailHash) {
    await supabase.from("trial_grants")
      .insert({ email_hash: emailHash, card_fingerprint_hash: fpHash, user_id: sub.metadata?.user_id ?? null })
      .then(({ error }) => { if (error && error.code !== "23505") console.warn("[webhook] trial_grants insert:", error.message); });
  }

  // If the card was already used and this signup got a trial anyway, end the
  // trial now so it converts to an immediate charge instead of a free ride.
  if (fingerprintSeenBefore && sub.status === "trialing") {
    console.log("[webhook] repeat card fingerprint — revoking trial for", sub.id);
    const updated = await stripe.subscriptions.update(sub.id, { trial_end: "now", proration_behavior: "none" });
    await syncSubscription(updated, email);
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const signature = req.headers.get("stripe-signature");
  const body = await req.text();
  if (!signature) return new Response("missing signature", { status: 400 });

  // deno-lint-ignore no-explicit-any
  let event: any;
  try {
    event = await stripe.webhooks.constructEventAsync(body, signature, STRIPE_WEBHOOK_SECRET, undefined, cryptoProvider);
  } catch (e) {
    console.error("[webhook] signature verification failed:", e instanceof Error ? e.message : e);
    return new Response("invalid signature", { status: 400 });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
        await handleCheckoutCompleted(event.data.object);
        break;
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        await syncSubscription(event.data.object);
        break;
      case "invoice.paid":
      case "invoice.payment_failed": {
        const subId = event.data.object.subscription;
        if (subId) await syncSubscription(await stripe.subscriptions.retrieve(subId));
        break;
      }
      default:
        // Unhandled event types are fine — just acknowledge.
        break;
    }
  } catch (e) {
    console.error("[webhook] handler error:", e instanceof Error ? e.message : e);
    // 500 tells Stripe to retry later; our handlers are idempotent so retries are safe.
    return new Response("handler error", { status: 500 });
  }

  return new Response(JSON.stringify({ received: true }), { status: 200, headers: { "Content-Type": "application/json" } });
});
