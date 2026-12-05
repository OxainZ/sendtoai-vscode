// Stripe (Managed Payments) sales → Send to AI license keys.
//
// Stripe sells but does not issue license keys. This module does:
//   - checkout.session.completed / async_payment_succeeded → issue a key
//   - GET /thanks?session_id=…  → the buyer's key, shown right after paying
//   - charge.refunded (full) / charge.dispute.created     → disable the key
//   - charge.dispute.closed (won / withdrawn)             → enable it again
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

import { getRecord, putRecord, updateRecord, PRODUCT_ID } from './licenses.js';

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
  // The payment links carry metadata.sendtoai_plan, which Stripe copies to
  // every Checkout Session they create. That is the plan the buyer chose,
  // whatever the currency, discount or quantity; the amount is the fallback.
  const plan = String(session.metadata?.sendtoai_plan ?? '').toLowerCase();
  if (plan === 'team') { return true; }
  if (plan === 'pro') { return false; }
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
  const paymentIntent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
  const found = await findForSession(session.id, env);
  if (found) {
    // A retry after a half-finished first delivery: make sure the refund lookup exists.
    const pi = found.record.payment_intent ?? paymentIntent;
    if (pi) { await env.LICENSES.put(`pi:${pi}`, found.key); }
    return found;
  }
  // A 100%-off code completes with nothing to pay; that is still a sale.
  const paid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
  if (session.status !== 'complete' || !paid) { return { pending: true }; }
  // Live service: a sandbox checkout must not mint a key that works for real.
  if (String(env.REQUIRE_LIVEMODE ?? '').toLowerCase() === 'on' && session.livemode !== true) { return { pending: true, sandbox: true }; }

  const key = await keyForSession(env.KEYGEN_SECRET, session.id);
  // A refund or dispute that arrived BEFORE this event left a marker.
  const revoked = paymentIntent ? await env.LICENSES.get(`revoked:${paymentIntent}`) : null;
  const record = {
    key,
    id: null,
    disabled: !!revoked,
    ...(revoked ? { disabled_reason: revoked } : {}),
    activation_limit: isTeamPurchase(session, env) ? TEAM_ACTIVATIONS : PRO_ACTIVATIONS,
    product_id: PRODUCT_ID,
    variant_id: null,
    order_id: session.id,
    email: session.customer_details?.email ?? null,
    source: 'stripe',
    livemode: session.livemode === true,
    payment_intent: paymentIntent,
    created_at: new Date((session.created ?? Date.now() / 1000) * 1000).toISOString(),
    instances: [],
    removed: [],
  };
  // Lookup first: if the record write then fails, the retry redoes both.
  if (paymentIntent) { await env.LICENSES.put(`pi:${paymentIntent}`, key); }
  await putRecord(env.LICENSES, record);
  return { key, record };
}

// ── Key e-mail (Resend) ───────────────────────────────────────────────────────
// Sent once per key, after it is issued. Optional: without RESEND_API_KEY the
// thank-you page is the only delivery. A temporary failure (429, 5xx,
// network) throws, so the webhook answers 500 and Stripe re-delivers. An
// address Resend refuses (400, 422) is permanent and recorded. Anything else
// (a wrong API key, an unverified domain) is OUR configuration: it is noted,
// the webhook still succeeds, and the e-mail is tried again when the buyer's
// key page is opened, so fixing the configuration is enough.

const RESEND_API = 'https://api.resend.com/emails';
const SITE_FROM = 'Send to AI <keys@sendtoai.dev>';

export function keyEmail(record, thanksUrl) {
  const team = record.activation_limit >= TEAM_ACTIVATIONS;
  const plan = team ? 'Team pack' : 'Pro';
  const text = [
    `Thank you for buying Send to AI ${plan}.`,
    '',
    `Your license key: ${record.key}`,
    '',
    `Activate in one click: open your key page and press "Activate in VS Code" (or Cursor / Windsurf): ${thanksUrl}`,
    '',
    'Or by hand:',
    '  1. In VS Code press Ctrl+Shift+P (Cmd+Shift+P on Mac).',
    '  2. Run "Send to AI: Enter License Key" and paste the key.',
    '',
    `It works on up to ${record.activation_limit} machines. Keep this email: it is your copy of the key.`,
    `Your key page: ${thanksUrl}`,
    '',
    'Questions or a refund (30 days, no questions): reply to this email or write to support@sendtoai.dev.',
  ].join('\n');
  const html = `<!DOCTYPE html><html><body style="font:16px/1.5 system-ui,sans-serif;color:#1a1a1a;max-width:560px">
<p>Thank you for buying Send to AI ${plan}.</p>
<p>Your license key:</p>
<p style="font:20px ui-monospace,Consolas,monospace;background:#f3f3f6;border:1px solid #ddd;border-radius:8px;padding:12px;word-break:break-all">${esc(record.key)}</p>
<p><a href="${esc(thanksUrl)}" style="display:inline-block;padding:10px 18px;border-radius:6px;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600">Open your key page to activate in one click</a></p>
<p><b>Or by hand:</b> in VS Code press <b>Ctrl+Shift+P</b> (<b>Cmd+Shift+P</b> on Mac), run <b>Send to AI: Enter License Key</b> and paste the key.</p>
<p>It works on up to ${record.activation_limit} machines. Keep this email: it is your copy of the key. Your key page: <a href="${esc(thanksUrl)}">${esc(thanksUrl)}</a></p>
<p style="color:#666;font-size:14px">Questions or a refund (30 days, no questions): reply to this email or write to support@sendtoai.dev.</p>
</body></html>`;
  return { subject: `Your Send to AI ${plan} license key`, text, html };
}

export async function emailKey(record, env, fetchImpl = fetch) {
  if (!env.RESEND_API_KEY || !record.email || record.emailed_at || record.email_error) { return 'skipped'; }
  const origin = env.PUBLIC_ORIGIN ?? 'https://sendtoai-refund-hook.oxainz.workers.dev';
  const msg = keyEmail(record, `${origin}/thanks?session_id=${record.order_id}`);
  let res;
  try {
    res = await fetchImpl(RESEND_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `sendtoai-key-${record.order_id}`,
      },
      body: JSON.stringify({ from: env.EMAIL_FROM ?? SITE_FROM, to: [record.email], reply_to: 'support@sendtoai.dev', ...msg }),
    });
  } catch (e) { throw new Error(`send key email: ${e}`); }
  // Patches, never whole-record writes: the buyer may be activating right now.
  if (res.ok) {
    record.emailed_at = new Date().toISOString();
    await updateRecord(env.LICENSES, record.key, { type: 'patch', fields: { emailed_at: record.emailed_at, email_last_error: null } });
    return 'sent';
  }
  if (res.status === 429 || res.status >= 500) { throw new Error(`send key email: HTTP ${res.status}`); }
  let detail = '';
  try { detail = (await res.json())?.message ?? ''; } catch { /* no body */ }
  const note = `HTTP ${res.status} ${detail}`.trim().slice(0, 200);
  const permanent = res.status === 400 || res.status === 422;
  console.error(JSON.stringify({ event: 'key-email', status: res.status, permanent, detail: detail.slice(0, 120) }));
  await updateRecord(env.LICENSES, record.key, { type: 'patch', fields: permanent ? { email_error: note } : { email_last_error: note } });
  return 'failed';
}

/** Disable the key bought with a PaymentIntent. Returns 'disabled' | 'already-disabled' | 'not-found'. */
export async function revokeForPaymentIntent(paymentIntent, env, reason = 'refund') {
  if (!paymentIntent) { return 'not-found'; }
  const key = await env.LICENSES.get(`pi:${paymentIntent}`);
  const r = key ? await updateRecord(env.LICENSES, key, { type: 'disable', reason }) : null;
  if (!r?.record) {
    // The sale's own event has not arrived yet (or failed half-way). Leave a
    // marker so the key is born disabled when it does. A refund marker is
    // final: a dispute must not replace it, or winning that dispute would
    // clear it and the refunded key would be born enabled.
    const marker = `revoked:${paymentIntent}`;
    if (reason === 'refund' || await env.LICENSES.get(marker) !== 'refund') { await env.LICENSES.put(marker, reason); }
    return 'not-found';
  }
  // 'disabled' also covers a dispute-disabled key that has now been refunded.
  return r.changed ? 'disabled' : 'already-disabled';
}

/** A dispute the buyer lost or withdrew: undo the disable it caused. Returns 'enabled' | 'unchanged' | 'not-found'. */
export async function restoreAfterDispute(paymentIntent, env) {
  if (!paymentIntent) { return 'not-found'; }
  if (await env.LICENSES.get(`revoked:${paymentIntent}`) === 'dispute') { await env.LICENSES.put(`revoked:${paymentIntent}`, ''); }
  const key = await env.LICENSES.get(`pi:${paymentIntent}`);
  const r = key ? await updateRecord(env.LICENSES, key, { type: 'enable-if', reason: 'dispute' }) : null;
  if (!r?.record) { return 'not-found'; }
  return r.changed ? 'enabled' : 'unchanged';
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export async function handleStripeWebhook(request, env, fetchImpl = fetch) {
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
      const email = r.pending ? 'skipped' : await emailKey(r.record, env, fetchImpl);
      // The session id opens the key page, so only its tail is logged.
      console.log(JSON.stringify({ event: type, session: String(obj.id).slice(-6), issued: !r.pending, email, livemode: event.livemode, ...(r.sandbox ? { sandbox: true } : {}) }));
      return json({ ok: true, issued: !r.pending, ...(email === 'skipped' ? {} : { email }) });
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
      const status = await revokeForPaymentIntent(pi(obj.payment_intent), env, 'dispute');
      console.log(JSON.stringify({ event: type, payment_intent: pi(obj.payment_intent), status }));
      return json({ ok: true, status });
    }
    if (type === 'charge.dispute.closed') {
      // won = decided for us; warning_closed = an inquiry that never became a chargeback.
      if (!['won', 'warning_closed'].includes(obj.status)) { return json({ ok: true, ignored: `dispute ${obj.status}` }); }
      const status = await restoreAfterDispute(pi(obj.payment_intent), env);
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
ol{padding-left:20px}.muted{color:#666;font-size:14px}
.btn{display:inline-block;margin:4px 6px 4px 0;padding:10px 16px;border-radius:6px;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600}
.btn.alt{background:#eef;color:#4f46e5;border:1px solid #c7c7f5}</style></head><body>${inner}</body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

// Editors that open `<scheme>://oxainz.sendtoai/activate?key=…` in the extension's URI handler.
const EDITORS = [['vscode', 'VS Code'], ['cursor', 'Cursor'], ['windsurf', 'Windsurf'], ['vscodium', 'VSCodium']];
export function activateLinks(key) {
  const q = encodeURIComponent(key);
  return EDITORS.map(([scheme, name], i) =>
    `<a class="btn${i ? ' alt' : ''}" href="${scheme}://oxainz.sendtoai/activate?key=${q}">Activate in ${name}</a>`).join(' ');
}

export async function handleThanks(url, env, fetchImpl = fetch) {
  const sessionId = url.searchParams.get('session_id') ?? '';
  if (!SESSION_RE.test(sessionId)) {
    return page('Send to AI', '<h1>Link not recognised</h1><p>Email <a href="mailto:support@sendtoai.dev">support@sendtoai.dev</a> with your receipt and we will send your key.</p>', 404);
  }
  let r;
  try { r = await findForSession(sessionId, env); }
  catch (e) {
    console.error(JSON.stringify({ event: 'thanks', session: sessionId.slice(-6), error: String(e) }));
    return page('Send to AI', '<h1>Almost there</h1><p>We could not load your key just now. Refresh this page in a minute, or email <a href="mailto:support@sendtoai.dev">support@sendtoai.dev</a> with your receipt.</p>', 503);
  }
  if (!r) {
    // Stripe's webhook usually lands within seconds of the redirect.
    return page('Send to AI', '<h1>Confirming your payment…</h1><p>This page refreshes by itself; your key appears here in a few seconds. If it has not after a few minutes, email <a href="mailto:support@sendtoai.dev">support@sendtoai.dev</a> with your receipt.</p>', 202, true);
  }
  if (r.record.disabled) {
    return page('Send to AI', '<h1>This purchase was refunded</h1><p>Its license key is no longer active. If that is not what you expected, email <a href="mailto:support@sendtoai.dev">support@sendtoai.dev</a> with your receipt.</p>');
  }
  // The key e-mail did not go out with the webhook (our configuration at the
  // time): try once more now. Never let it break the page.
  if (r.record.email && !r.record.emailed_at && !r.record.email_error) {
    try { await emailKey(r.record, env, fetchImpl); } catch (e) { console.error(JSON.stringify({ event: 'thanks-email', error: String(e) })); }
  }
  const team = r.record.activation_limit >= TEAM_ACTIVATIONS;
  return page(team ? 'Your Send to AI Team pack key' : 'Your Send to AI Pro key', `
<h1>Thank you! Here is your ${team ? 'Team pack' : 'Pro'} license key</h1>
<code id="k">${esc(r.key)}</code>
<button onclick="navigator.clipboard.writeText(document.getElementById('k').textContent).then(()=>this.textContent='Copied')">Copy key</button>
<h2>Activate it in one click</h2>
<p class="open">${activateLinks(r.key)}</p>
<p class="muted">Your editor asks you to confirm, then Pro is on. Needs Send to AI 3.17 or later.</p>
<p>Or by hand: press <b>Ctrl+Shift+P</b> (<b>Cmd+Shift+P</b> on Mac), run <b>Send to AI: Enter License Key</b> and paste the key.</p>
<p>Works on up to ${r.record.activation_limit} machines. <b>Save this key</b>: bookmark this page or keep it in a password manager.</p>
<p class="muted">Lost it? Email support@sendtoai.dev with your receipt. 30-day no-questions refund.</p>`);
}
