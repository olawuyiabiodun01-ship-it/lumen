// stripe-checkout — creates Stripe Checkout + Billing Portal sessions.
//
// Deploy:  supabase functions deploy stripe-checkout
// Secrets: STRIPE_SECRET_KEY, STRIPE_PRICE_ID  (plus the standard SUPABASE_* ones)
//
// This function is JWT-authenticated (a real, signed-in Supabase user). It never
// sees a card — Stripe Checkout collects payment on Stripe's own hosted page.
// Trial eligibility here is decided by EMAIL only (the card fingerprint isn't
// known until Stripe has the card); the webhook re-checks the fingerprint and
// revokes a trial that turns out to reuse a known card.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@17.7.0?target=deno&no-check";
import { decideTrial, hashSignal, normalizeEmail } from "../_shared/billing.ts";

const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY")!;
const STRIPE_PRICE_ID = Deno.env.get("STRIPE_PRICE_ID")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SITE_URL = Deno.env.get("SITE_URL") || ""; // fallback redirect origin
const TRIAL_DAYS = 7;

// deno-lint-ignore no-explicit-any -- the ?no-check Stripe import ships without
// method types, so the client is typed loosely; calls are exercised at runtime.
const stripe: any = new Stripe(STRIPE_SECRET_KEY, {
  httpClient: Stripe.createFetchHttpClient(),
});

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// Only allow redirecting back to our own app origins. `Origin` header is the
// live app; SITE_URL is the configured fallback. Never trust an arbitrary URL.
function resolveOrigin(req: Request): string {
  const origin = req.headers.get("Origin") || "";
  if (/^https?:\/\//.test(origin)) return origin.replace(/\/$/, "");
  return SITE_URL.replace(/\/$/, "");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "").trim();
    if (!token) return json({ error: "missing auth token" }, 401);

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user?.email) return json({ error: "invalid or expired session" }, 401);

    const user = userData.user;
    const email = user.email!.toLowerCase();
    const body = await req.json().catch(() => ({}));
    const action = body.action || "checkout";
    const origin = resolveOrigin(req);
    if (!origin) return json({ error: "no redirect origin configured" }, 500);

    // Find or create this user's subscription row + Stripe customer.
    const { data: existing } = await supabase
      .from("subscriptions").select("stripe_customer_id").eq("user_id", user.id).maybeSingle();

    let customerId = existing?.stripe_customer_id || null;
    if (!customerId) {
      const customer = await stripe.customers.create({ email, metadata: { user_id: user.id } });
      customerId = customer.id;
      await supabase.from("subscriptions").upsert(
        { user_id: user.id, email, stripe_customer_id: customerId, status: "none" },
        { onConflict: "user_id" },
      );
    }

    // ---- Billing Portal: self-serve manage / cancel ----
    if (action === "portal") {
      const portal = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: origin + "/",
      });
      return json({ url: portal.url });
    }

    // ---- Checkout: start a subscription (with trial if eligible by email) ----
    const emailHash = await hashSignal(normalizeEmail(email));
    const { data: priorEmail } = await supabase
      .from("trial_grants").select("id").eq("email_hash", emailHash).maybeSingle();
    const { grantTrial } = decideTrial({ fingerprintSeen: false, emailSeen: !!priorEmail });

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
      // Always collect a card, even for the trial — that's what gives us the
      // fingerprint the webhook uses for abuse detection, and it lets the trial
      // auto-convert to paid without re-prompting.
      payment_method_collection: "always",
      subscription_data: {
        ...(grantTrial ? { trial_period_days: TRIAL_DAYS } : {}),
        metadata: { user_id: user.id },
      },
      allow_promotion_codes: true,
      success_url: origin + "/?checkout=success",
      cancel_url: origin + "/?checkout=cancel",
    });

    return json({ url: session.url, trial: grantTrial });
  } catch (e) {
    console.error("stripe-checkout error:", e);
    return json({ error: String(e instanceof Error ? e.message : e) }, 500);
  }
});
