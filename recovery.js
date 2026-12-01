"use strict";
/**
 * Abandoned checkout recovery.
 *
 * Why this exists: Shopify's own "Recover abandoned checkout" automation is on, fires on
 * every abandoned checkout, and then fails at the last step with "customer is not
 * subscribed to marketing". Its final action is a MARKETING email, which refuses a
 * non-subscriber by design. Over 28 days that produced 22 abandoned checkouts and 1 sent
 * email. Nothing in Shopify's settings changes that: there is no abandoned checkout
 * template under Settings > Notifications, and the manual "send recovery email" button
 * has been removed from the admin. So the mail has to leave from our side.
 *
 * Shape: poll, don't listen. Shopify has no "checkout abandoned" webhook, only
 * checkouts/create and checkouts/update which fire while the shopper is still typing.
 * Polling a list every half hour is both simpler and the only way to apply "and they
 * still have not ordered an hour later".
 *
 * Deliberately conservative. It will not send unless RECOVERY_ENABLED is "true" AND the
 * SMTP settings are present, it never sends twice for the same checkout, it honours an
 * unsubscribe, and it ignores anything Shopify has already emailed about.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const {
  RECOVERY_ENABLED = "false",
  RECOVERY_POLL_MINUTES = "30",
  RECOVERY_DELAY_MINUTES = "60",      // how long to let them come back on their own
  RECOVERY_MAX_AGE_HOURS = "24",      // past this, a reminder is just noise
  RECOVERY_MIN_TOTAL = "0",           // skip trivial carts, in shop currency
  RECOVERY_COOLDOWN_HOURS = "24",     // never mail the same person twice inside this
  RECOVERY_DRY_RUN = "false",         // log what it would send, send nothing
  DATA_DIR = "./data",

  // "graph" for Microsoft 365 (what elixirbeauty.com runs on), "smtp" for anything else.
  MAIL_PROVIDER = "graph",

  SMTP_HOST = "",
  SMTP_PORT = "465",
  SMTP_USER = "",
  SMTP_PASS = "",
  MAIL_FROM = "",
  MAIL_FROM_NAME = "Elixir Beauty",
  MAIL_REPLY_TO = "",

  PUBLIC_URL = "",                    // this service's own https URL, for the opt-out link
  SHOPIFY_CLIENT_SECRET = "",         // reused to sign opt-out tokens
  STORE_NAME = "Elixir Beauty",
  STORE_URL = "https://www.elixirbeauty.com",
} = process.env;

const whatsapp = require("./whatsapp");
const smtpMailer = require("./mailer");
const graphMailer = require("./graph-mailer");

const useGraph = String(MAIL_PROVIDER).toLowerCase() !== "smtp";
const mailer = useGraph ? graphMailer : smtpMailer;

const STATE_FILE = path.join(DATA_DIR, "recovery.json");
const on = (v) => String(v).toLowerCase() === "true";

/* ---------- state ------------------------------------------------------------------
 * A flat JSON file: which checkouts we have mailed, and who has opted out. Small enough
 * that rewriting it whole is fine at this volume.
 *
 * It must live on a PERSISTENT volume. Without one a redeploy loses the sent list, and a
 * checkout still inside the window could be mailed a second time. The window is capped at
 * RECOVERY_MAX_AGE_HOURS precisely so that the damage from losing this file is bounded to
 * one day of checkouts rather than all of them. See the README. */

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    const s = JSON.parse(raw);
    return { sent: s.sent || {}, sentWa: s.sentWa || {}, optOut: s.optOut || {}, lastTo: s.lastTo || {} };
  } catch (_) {
    return { sent: {}, sentWa: {}, optOut: {}, lastTo: {} };
  }
}

function saveState(state) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // Forget sent markers older than a week: the window is 24h, so anything older can
    // never be a candidate again and would only grow the file.
    const cutoff = Date.now() - 7 * 86400000;
    for (const [id, at] of Object.entries(state.sent)) {
      if (Number(at) && Number(at) < cutoff) delete state.sent[id];
    }
    for (const [to, at] of Object.entries(state.lastTo || {})) {
      if (Number(at) && Number(at) < cutoff) delete state.lastTo[to];
    }
    for (const [id, at] of Object.entries(state.sentWa || {})) {
      if (Number(at) && Number(at) < cutoff) delete state.sentWa[id];
    }
    fs.writeFileSync(STATE_FILE, JSON.stringify(state), "utf8");
  } catch (e) {
    console.warn("recovery: could not write state:", e.message);
  }
}

/* ---------- opt out ------------------------------------------------------------------
 * Signed so the link cannot be forged and the list cannot be enumerated by guessing
 * addresses. Not a secret, just a proof that we issued it. */

function optOutToken(email) {
  return crypto.createHmac("sha256", SHOPIFY_CLIENT_SECRET || "unset")
    .update(String(email).toLowerCase()).digest("hex").slice(0, 32);
}

function optOutUrl(email) {
  if (!PUBLIC_URL) return "";
  const q = new URLSearchParams({ e: String(email).toLowerCase(), t: optOutToken(email) });
  return `${PUBLIC_URL.replace(/\/+$/, "")}/recovery/opt-out?${q}`;
}

/** Called by server.js for GET /recovery/opt-out. Returns an HTML page to show. */
function handleOptOut(query) {
  const email = String(query.get("e") || "").toLowerCase();
  const token = String(query.get("t") || "");
  const ok = email && token && crypto.timingSafeEqual(
    Buffer.from(token.padEnd(32).slice(0, 32)),
    Buffer.from(optOutToken(email).padEnd(32).slice(0, 32))
  );
  if (!ok) return { status: 400, html: page("That link is not valid.", "") };

  const state = loadState();
  state.optOut[email] = Date.now();
  saveState(state);
  console.log("recovery: opted out", email);
  return { status: 200, html: page("You are unsubscribed.", "You will not get cart reminders from us again. Your orders are not affected.") };
}

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#faf9f7;color:#1a1a1a;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}
.c{max-width:28rem;text-align:center}h1{font-size:1.15rem;font-weight:600;letter-spacing:.04em}p{color:#5a5a5a;line-height:1.6;font-size:.95rem}a{color:#b87253}</style></head>
<body><div class="c"><h1>${esc(title)}</h1><p>${esc(body)}</p><p><a href="${esc(STORE_URL)}">${esc(STORE_NAME)}</a></p></div></body></html>`;
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- fetch --------------------------------------------------------------------
 * Field names verified against the Admin GraphQL docs rather than guessed:
 *   abandonedCheckoutUrl   the link that restores their cart
 *   customer { email }     there is NO top level email field on the object
 *   totalPriceSet          there is no plain totalPrice
 *   lineItems              originalTotalPriceSet, not price
 * sortKey CREATED_AT matches the created_at filter, which the docs say is needed or the
 * range query can time out. */

const QUERY = `
query($q:String!,$n:Int!){
  abandonedCheckouts(first:$n, query:$q, sortKey:CREATED_AT, reverse:true){
    nodes{
      id
      name
      createdAt
      completedAt
      abandonedCheckoutUrl
      customer{ email firstName phone }
      billingAddress{ phone countryCodeV2 }
      shippingAddress{ phone countryCodeV2 }
      totalPriceSet{ shopMoney{ amount currencyCode } }
      lineItems(first:20){
        nodes{
          title
          quantity
          variantTitle
          image{ url }
          originalTotalPriceSet{ shopMoney{ amount currencyCode } }
        }
      }
    }
  }
}`;

async function fetchCandidates(gql, sinceIso) {
  // status:open          not converted and not archived
  // recovery_state       belt and braces with completedAt below
  // email_state:not_sent leave alone anything Shopify itself managed to mail, so a
  //                      subscriber never gets both their email and ours
  const q = `status:open recovery_state:not_recovered email_state:not_sent created_at:>'${sinceIso}'`;
  const res = await gql(QUERY, { q, n: 50 });
  if (res?.errors?.length) throw new Error("GraphQL: " + res.errors.map((e) => e.message).join("; "));
  const nodes = res?.data?.abandonedCheckouts?.nodes;
  if (!Array.isArray(nodes)) {
    // data:null with no errors is what a protected-customer-data refusal looks like.
    throw new Error("no abandonedCheckouts in response (protected customer data access may be required)");
  }
  return nodes;
}

/* ---------- the message --------------------------------------------------------------
 * Bilingual in one email rather than picking a language. AbandonedCheckout carries no
 * locale field, and guessing from the address is worse than showing both. English first,
 * Arabic underneath, which is how the rest of the storefront reads to a UAE shopper. */

function money(set) {
  const m = set?.shopMoney;
  if (!m) return "";
  const n = Number(m.amount);
  return `${isFinite(n) ? n.toFixed(2) : m.amount} ${m.currencyCode}`;
}

function compose(co) {
  const first = (co.customer?.firstName || "").trim();
  const items = (co.lineItems?.nodes || []).filter(Boolean);
  const total = money(co.totalPriceSet);
  const url = co.abandonedCheckoutUrl;
  const optOut = optOutUrl(co.customer?.email);

  const rows = items.map((li) => {
    const name = esc([li.title, li.variantTitle].filter(Boolean).join(" · "));
    const qty = Number(li.quantity) || 1;
    const img = li.image?.url ? `<img src="${esc(li.image.url)}" width="56" height="56" alt="" style="display:block;border-radius:4px;object-fit:cover">` : "";
    return `<tr>
      <td style="padding:10px 12px 10px 0;vertical-align:top;width:56px">${img}</td>
      <td style="padding:10px 0;vertical-align:top;font-size:14px;line-height:1.45;color:#1a1a1a">${name}${qty > 1 ? ` <span style="color:#8a8a8a">× ${qty}</span>` : ""}</td>
      <td style="padding:10px 0 10px 12px;vertical-align:top;font-size:14px;color:#5a5a5a;white-space:nowrap;text-align:right">${esc(money(li.originalTotalPriceSet))}</td>
    </tr>`;
  }).join("");

  const subject = first
    ? `${first}, your Elixir basket is still here`
    : "Your Elixir basket is still here";

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f4f4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:28px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:34rem;background:#ffffff;border:1px solid rgba(0,0,0,.08);border-radius:10px;overflow:hidden">

<tr><td style="padding:26px 26px 6px;font-family:Georgia,'Times New Roman',serif;font-size:21px;letter-spacing:.14em;text-transform:uppercase;color:#1a1a1a">${esc(STORE_NAME)}</td></tr>

<tr><td style="padding:10px 26px 0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:15px;line-height:1.6;color:#1a1a1a">
<p style="margin:0 0 14px">${first ? esc(first) + "," : "Hello,"} you left these with us. They are still reserved in your basket.</p>
</td></tr>

<tr><td style="padding:6px 26px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;border-top:1px solid rgba(0,0,0,.08);border-bottom:1px solid rgba(0,0,0,.08)">${rows}</table>
</td></tr>

<tr><td style="padding:14px 26px 0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:15px;color:#1a1a1a;text-align:right"><strong>${esc(total)}</strong></td></tr>

<tr><td style="padding:22px 26px 6px" align="center">
<a href="${esc(url)}" style="display:inline-block;background:#1a1a1a;color:#ffffff;text-decoration:none;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:13px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;padding:14px 34px;border-radius:6px">Complete your order</a>
</td></tr>

<tr><td style="padding:16px 26px 0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:13px;line-height:1.6;color:#5a5a5a">
Free delivery across the UAE · Cash on delivery available · 100% authentic
</td></tr>

<tr><td style="padding:18px 26px 0" dir="rtl">
<div style="font-family:'Tajawal',system-ui,sans-serif;font-size:14px;line-height:1.75;color:#1a1a1a;border-top:1px solid rgba(0,0,0,.08);padding-top:16px">
سلّتك ما زالت محفوظة لديك. أكمل طلبك من الزر أعلاه.<br>
<span style="color:#5a5a5a;font-size:13px">توصيل مجاني داخل الإمارات · الدفع عند الاستلام متاح · منتجات أصلية 100%</span>
</div>
</td></tr>

<tr><td style="padding:20px 26px 26px;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:11.5px;line-height:1.6;color:#9a9a9a;border-top:1px solid rgba(0,0,0,.06);margin-top:10px">
You are getting this because you started a checkout at ${esc(STORE_NAME)}.${optOut ? ` <a href="${esc(optOut)}" style="color:#9a9a9a">Don't send me cart reminders</a>.` : ""}
</td></tr>

</table></td></tr></table></body></html>`;

  const text = [
    first ? `${first},` : "Hello,",
    "",
    "You left these with us:",
    ...items.map((li) => `  ${[li.title, li.variantTitle].filter(Boolean).join(" - ")}${(Number(li.quantity) || 1) > 1 ? ` x${li.quantity}` : ""}  ${money(li.originalTotalPriceSet)}`),
    "",
    `Total: ${total}`,
    "",
    "Complete your order:",
    url,
    "",
    "Free delivery across the UAE. Cash on delivery available.",
    "",
    "سلّتك ما زالت محفوظة. أكمل طلبك من الرابط أعلاه.",
    "",
    optOut ? `Stop cart reminders: ${optOut}` : "",
  ].filter((l) => l !== null).join("\n");

  return { subject, html, text };
}

/* ---------- the run ----------------------------------------------------------------- */

function configured() {
  if (!MAIL_FROM) return false;
  return useGraph ? graphMailer.configured() : !!(SMTP_HOST && SMTP_USER && SMTP_PASS);
}

async function runOnce(gql) {
  const state = loadState();
  const now = Date.now();
  const maxAgeMs = Number(RECOVERY_MAX_AGE_HOURS) * 3600000;
  const delayMs = Number(RECOVERY_DELAY_MINUTES) * 60000;
  const minTotal = Number(RECOVERY_MIN_TOTAL) || 0;
  const dryRun = on(RECOVERY_DRY_RUN);
  const cooldownMs = Number(RECOVERY_COOLDOWN_HOURS) * 3600000;

  const since = new Date(now - maxAgeMs).toISOString();
  const all = await fetchCandidates(gql, since);

  /* One email per person per run, and only their newest cart.
   *
   * Shoppers abandon the same cart more than once. The live data on the first dry run had
   * one address with two checkouts nine minutes apart for the same AED 145 basket, which
   * would have been two identical emails. Shopify lists each attempt as its own record,
   * so the de-duplication has to happen here. The newest is kept because it is the one
   * whose abandonedCheckoutUrl reflects what they last had in the basket. */
  const newestPerEmail = new Map();
  for (const co of all) {
    const key = (co.customer?.email || "").trim().toLowerCase();
    if (!key) continue;
    const prev = newestPerEmail.get(key);
    if (!prev || new Date(co.createdAt) > new Date(prev.createdAt)) newestPerEmail.set(key, co);
  }

  let sent = 0, skipped = 0;
  for (const co of all) {
    const email = (co.customer?.email || "").trim().toLowerCase();
    const age = now - new Date(co.createdAt).getTime();
    const total = Number(co.totalPriceSet?.shopMoney?.amount || 0);

    const why =
      !email ? "no email on the checkout"
      : co.completedAt ? "already completed"
      : age < delayMs ? "too fresh"
      : age > maxAgeMs ? "too old"
      : total < minTotal ? "below the minimum"
      : state.sent[co.id] ? "already sent"
      : state.optOut[email] ? "opted out"
      : newestPerEmail.get(email) !== co ? "superseded by a newer cart from the same person"
      : (now - Number(state.lastTo?.[email] || 0)) < cooldownMs ? "mailed this address recently"
      : !co.abandonedCheckoutUrl ? "no recovery url"
      : null;

    if (why) { skipped++; continue; }

    /* WhatsApp runs alongside the email rather than instead of it, and keeps its own
     * sent marker, so a failure on one channel does not block a retry on the other.
     * A shopper with both on file gets a nudge on each. To make it WhatsApp only, leave
     * the mail settings empty; to turn WhatsApp off, WA_ENABLED=false.
     *
     * The phone is whichever of the three places Shopify put one. Someone who abandoned
     * at the email step has none, which is most of the early abandonments, so this
     * reaches fewer people than the email does. */
    const addr = co.shippingAddress || co.billingAddress || null;
    const phone = whatsapp.normalise(
      co.customer?.phone || co.shippingAddress?.phone || co.billingAddress?.phone || "",
      addr?.countryCodeV2
    );
    if (whatsapp.enabled() && phone && !state.sentWa[co.id]) {
      try {
        const first = (co.customer?.firstName || "").trim() || "there";
        const res = await whatsapp.sendTemplate(
          phone,
          whatsapp.config.cartTemplate,
          whatsapp.config.cartLang,
          [first, money(co.totalPriceSet)],
          co.abandonedCheckoutUrl
        );
        if (res.ok && !res.dryRun) {
          state.sentWa[co.id] = now;
          saveState(state);
          console.log(`recovery: whatsapped ${phone} about ${co.name}`);
        } else if (!res.ok) {
          console.warn(`recovery: whatsapp skipped for ${co.name}: ${res.skipped || res.error}`);
        }
      } catch (e) {
        console.warn(`recovery: whatsapp failed for ${co.name}:`, e.message);
      }
    }

    const msg = compose(co);
    if (dryRun) {
      console.log(`recovery DRY RUN would email ${email} about ${co.name} (${money(co.totalPriceSet)})${phone ? ` [phone on file: ${phone}]` : " [no phone]"}`);
      sent++;
      continue;
    }

    try {
      await mailer.sendMail(
        {
          from: MAIL_FROM, fromName: MAIL_FROM_NAME, replyTo: MAIL_REPLY_TO || MAIL_FROM,
          // SMTP only; Graph ignores these.
          host: SMTP_HOST, port: SMTP_PORT, user: SMTP_USER, pass: SMTP_PASS,
          heloName: (MAIL_FROM.split("@")[1] || "localhost"),
        },
        {
          to: email, subject: msg.subject, html: msg.html, text: msg.text,
          replyTo: MAIL_REPLY_TO || MAIL_FROM,
          listUnsubscribe: optOutUrl(email),   // SMTP only, see graph-mailer.js
        }
      );
      state.sent[co.id] = now;
      state.lastTo[email] = now;  // holds the cooldown across runs, not just within one
      saveState(state);           // write per send, so a crash cannot replay the batch
      sent++;
      console.log(`recovery: emailed ${email} about ${co.name}`);
    } catch (e) {
      // Do NOT mark as sent: a transient SMTP failure should be retried next cycle.
      console.warn(`recovery: send failed for ${co.name}:`, e.message);
    }
  }

  return { considered: all.length, sent, skipped };
}

function start(gql) {
  if (!on(RECOVERY_ENABLED)) {
    console.log("recovery: disabled (set RECOVERY_ENABLED=true to switch it on)");
    return;
  }
  if (!configured() && !on(RECOVERY_DRY_RUN)) {
    console.warn(`recovery: enabled but ${useGraph ? "Graph" : "SMTP"} is not configured, so nothing will send`);
    return;
  }
  const everyMs = Math.max(5, Number(RECOVERY_POLL_MINUTES)) * 60000;
  const tick = () => {
    runOnce(gql)
      .then((r) => console.log(`recovery: considered ${r.considered}, sent ${r.sent}, skipped ${r.skipped}`))
      .catch((e) => console.warn("recovery:", e.message));
  };
  setTimeout(tick, 15000);        // let the process finish booting first
  setInterval(tick, everyMs);
  console.log(`recovery: on via ${useGraph ? "Microsoft Graph" : "SMTP"}, polling every ${everyMs / 60000} min${on(RECOVERY_DRY_RUN) ? " (DRY RUN)" : ""}`);
}

module.exports = { start, runOnce, handleOptOut, compose, configured };
