// Stripe (Managed Payments) sales → Send to AI license keys.
//
// Stripe sells but does not issue license keys. This module does:
//   - checkout.session.completed / async_payment_succeeded → issue a key
//   - GET /thanks?session_id=…  → the buyer's key, shown right after paying
//   - charge.refunded (full) / charge.dispute.created     → disable the key
//
// Everything comes from the signed webhook, so no Stripe API key is stored
// here. The key is DERIVED from the Checkout Session id (HMAC with
// KEYGEN_SECRET): re-delivered webhooks change nothing, and the thank-you page
// can find the key from the session id in its URL.
//
// Secrets: STRIPE_WEBHOOK_SECRET (whsec_…), KEYGEN_SECRET (long random string)
// Var:     TEAM_MIN_USD_CENTS  a purchase worth at least this much (before
//          discounts, in the original USD price) is the Team pack. Default 3000:
//          Pro is $14.99, Team is $39.

import { getRecord, putRecord, PRODUCT_ID } from './licenses.js';

const SIGNATURE_TOLERANCE_S = 300;
export const PRO_ACTIVATIONS = 5;
export const TEAM_ACTIVATIONS = 25;

const encoder = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

function safeEqual(a, b) {
  if (a.length !== b.length) { return false; }
  let diff = 0;
  for (let i = 0; i < a.length; i++) { diff |= a.charCodeAt(i) ^ b.charCodeAt(i); }
  return diff === 0;
}

/** Stripe-Signature: "t=<unix>,v1=<hex>[,v1=…]", HMAC-SHA256 over "<t>.<raw body>". */
export async function verifyStripeSignature(secret, rawBody, header, nowS = Math.floor(Date.now() / 1000)) {
  if (!secret || !header) { return false; }
  const parts = header.split(',').map(p => p.trim().split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!Number.isFinite(t) || sigs.length === 0) { return false; }
  if (Math.abs(nowS - t) > SIGNATURE_TOLERANCE_S) { return false; }
  const expected = await hmacHex(secret, `${t}.${rawBody}`);
  return sigs.some(s => safeEqual(expected, s));
}

/** Same format as Lemon Squeezy keys (8-4-4-4-12, A-Z0-9), so the extension accepts it unchanged. */
export async function keyForSession(secret, sessionId) {
  if (!secret) { throw new Error('KEYGEN_SECRET secret is not set'); }
  const h = (await hmacHex(secret, `sendtoai-license:${sessionId}`)).toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// The Team pack is the $39 price, Pro the $14.99 one. With adaptive pricing the
// buyer may pay in their own currency; currency_conversion keeps the original
// USD figures, so the decision never depends on exchange rates.
export function isTeamPurchase(session, env = {}) {
  const conv = session.currency_conversion;
  const currency = String(conv?.source_currency ?? session.currency ?? '').toLowerCase();
  const subtotal = conv?.amount_subtotal ?? session.amount_subtotal;
  const threshold = Number(env.TEAM_MIN_USD_CENTS ?? 3000);
  return currency === 'usd' && typeof subtotal === 'number' && subtotal >= threshold;
}

const SESSION_RE = /^cs_(test|live)_[A-Za-z0-9]+$/;

/** The record for a session, if its key has been issued. */
export async function findForSession(sessionId, env) {
  if (!SESSION_RE.test(sessionId ?? '')) { return null; }
  const key = await keyForSession(env.KEYGEN_SECRET, sessionId);
  const record = await getRecord(env.LICENSES, key);
  return record ? { key, record } : null;
}

/**
 * Issue (or find) the key for a paid Checkout Session taken from a SIGNED
 * webhook. Returns { key, record } or { pending: true } while unpaid.
 */
export async function issueFromSession(session, env) {
  if (!SESSION_RE.test(session?.id ?? '')) { throw new Error('bad session id'); }
  if (!env.LICENSES) { throw new Error('LICENSES KV binding is missing'); }
  const found = await findForSession(session.id, env);
  if (found) { return found; }
  if (session.status !== 'complete' || session.payment_status !== 'paid') { return { pending: true }; }

  const key = await keyForSession(env.KEYGEN_SECRET, session.id);
  const record = {
    key,
    id: null,
    disabled: false,
    activation_limit: isTeamPurchase(session, env) ? TEAM_ACTIVATIONS : PRO_ACTIVATIONS,
    product_id: PRODUCT_ID,
    variant_id: null,
    order_id: session.id,
    email: session.customer_details?.email ?? null,
    source: 'stripe',
    livemode: session.livemode === true,
    payment_intent: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null,
    created_at: new Date((session.created ?? Date.now() / 1000) * 1000).toISOString(),
    instances: [],
    removed: [],
  };
  await putRecord(env.LICENSES, record);
  if (record.payment_intent) { await env.LICENSES.put(`pi:${record.payment_intent}`, key); }
  return { key, record };
}

/** Disable the key bought with a PaymentIntent. Returns 'disabled' | 'already-disabled' | 'not-found'. */
export async function revokeForPaymentIntent(paymentIntent, env) {
  if (!paymentIntent) { return 'not-found'; }
  const key = await env.LICENSES.get(`pi:${paymentIntent}`);
  const record = key ? await getRecord(env.LICENSES, key) : null;
  if (!record) { return 'not-found'; }
  if (record.disabled) { return 'already-disabled'; }
  record.disabled = true;
  await putRecord(env.LICENSES, record);
  return 'disabled';
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export async function handleStripeWebhook(request, env) {
  const raw = await request.text();
  if (!(await verifyStripeSignature(env.STRIPE_WEBHOOK_SECRET, raw, request.headers.get('Stripe-Signature')))) {
    return new Response('Invalid signature', { status: 401 });
  }
  let event;
  try { event = JSON.parse(raw); } catch { return json({ ok: false, error: 'bad json' }, 400); }
  const type = event?.type ?? '';
  const obj = event?.data?.object ?? {};
  const pi = (v) => (typeof v === 'string' ? v : v?.id) ?? null;

  try {
    if (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') {
      const r = await issueFromSession(obj, env);
      console.log(JSON.stringify({ event: type, session: obj.id, issued: !r.pending, livemode: event.livemode }));
      return json({ ok: true, issued: !r.pending });
    }
    if (type === 'charge.refunded') {
      // Only a FULL refund revokes the key; a partial refund is a goodwill gesture.
      if (!(obj.refunded === true || (obj.amount > 0 && obj.amount_refunded >= obj.amount))) {
        return json({ ok: true, ignored: 'partial refund' });
      }
      const status = await revokeForPaymentIntent(pi(obj.payment_intent), env);
      console.log(JSON.stringify({ event: type, payment_intent: pi(obj.payment_intent), status }));
      return json({ ok: true, status });
    }
    if (type === 'charge.dispute.created') {
      const status = await revokeForPaymentIntent(pi(obj.payment_intent), env);
      console.log(JSON.stringify({ event: type, payment_intent: pi(obj.payment_intent), status }));
      return json({ ok: true, status });
    }
    return json({ ok: true, ignored: type });
  } catch (e) {
    // Non-2xx makes Stripe retry (for up to 3 days).
    console.error(JSON.stringify({ event: type, error: String(e) }));
    return json({ ok: false, error: String(e) }, 500);
  }
}

// ── Thank-you page ────────────────────────────────────────────────────────────

const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(title, inner, status = 200, refresh = false) {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">${refresh ? '<meta http-equiv="refresh" content="4">' : ''}<title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:620px;margin:48px auto;padding:0 20px;color:#1a1a1a}
h1{font-size:26px}code{display:block;font:20px ui-monospace,Consolas,monospace;background:#f3f3f6;border:1px solid #ddd;border-radius:8px;padding:14px;word-break:break-all}
button{margin-top:10px;font:inherit;padding:8px 16px;border-radius:6px;border:0;background:#4f46e5;color:#fff;cursor:pointer}
ol{padding-left:20px}.muted{color:#666;font-size:14px}</style></head><body>${inner}</body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

export async function handleThanks(url, env) {
  const sessionId = url.searchParams.get('session_id') ?? '';
  if (!SESSION_RE.test(sessionId)) {
    return page('Send to AI', '<h1>Link not recognised</h1><p>Email <a href="mailto:support@sendtoai.dev">support@sendtoai.dev</a> with your receipt and we will send your key.</p>', 404);
  }
  let r;
  try { r = await findForSession(sessionId, env); }
  catch (e) {
    console.error(JSON.stringify({ event: 'thanks', session: sessionId, error: String(e) }));
    return page('Send to AI', '<h1>Almost there</h1><p>We could not load your key just now. Refresh this page in a minute, or email <a href="mailto:support@sendtoai.dev">support@sendtoai.dev</a> with your receipt.</p>', 503);
  }
  if (!r) {
    // Stripe's webhook usually lands within seconds of the redirect.
    return page('Send to AI', '<h1>Confirming your payment…</h1><p>This page refreshes by itself; your key appears here in a few seconds. If it has not after a few minutes, email <a href="mailto:support@sendtoai.dev">support@sendtoai.dev</a> with your receipt.</p>', 202, true);
  }
  const team = r.record.activation_limit >= TEAM_ACTIVATIONS;
  return page(team ? 'Your Send to AI Team pack key' : 'Your Send to AI Pro key', `
<h1>Thank you! Here is your ${team ? 'Team pack' : 'Pro'} license key</h1>
<code id="k">${esc(r.key)}</code>
<button onclick="navigator.clipboard.writeText(document.getElementById('k').textContent).then(()=>this.textContent='Copied')">Copy key</button>
<h2>Activate it</h2>
<ol><li>In VS Code press <b>Ctrl+Shift+P</b> (<b>Cmd+Shift+P</b> on Mac).</li>
<li>Run <b>Send to AI: Enter License Key</b> and paste the key.</li></ol>
<p>Works on up to ${r.record.activation_limit} machines. <b>Save this key</b>: bookmark this page or keep it in a password manager.</p>
<p class="muted">Lost it? Email support@sendtoai.dev with your receipt. 30-day no-questions refund.</p>`);
}
