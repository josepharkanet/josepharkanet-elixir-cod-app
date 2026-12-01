"use strict";
/**
 * WhatsApp Cloud API sender.
 *
 * Two things shape everything here, and neither is a choice we made:
 *
 * 1. You cannot send free text. Outside the 24 hour window that opens when a customer
 *    messages you first, every message must be a TEMPLATE that Meta has approved in
 *    advance. So the wording lives in WhatsApp Manager, not in this file. All this code
 *    does is name a template and fill its {{1}}, {{2}} placeholders in order.
 *
 * 2. A template's URL button cannot carry a whole arbitrary link. The template defines a
 *    fixed base such as https://www.elixirbeauty.com/{{1}} and the message supplies only
 *    the suffix. linkSuffix() below strips the base off a Shopify URL for exactly that.
 *
 * Template names and languages come from env, because they have to match what Meta
 * actually approved, which is not known until it is approved.
 *
 * Status as of 1 Dec 2026. LIVE on +971 54 514 1572 (phone number ID 1439557565916070),
 * on WhatsApp Business Account 1840784297338243, reached through app 2628168481000686.
 *
 * Note that the account and the app do NOT belong to the same pair you would guess. The
 * app was first connected to 1382576980627450, which Meta auto-created and named "Test
 * WhatsApp Business Account". That one is a dead end: its +1 555 test number CANNOT be
 * deleted ("Test phone number cannot be deleted"), and an unverified business is capped
 * at one number per account, so a real number can never go on it. The templates had to
 * be rebuilt on 1840784297338243, whose placeholder number could be removed. The token
 * still works across both because the system user holds both accounts.
 *
 * Three templates, all English:
 *
 *   order_confirmed   Utility     APPROVED   {{1}} name, {{2}} order number, {{3}} total
 *                                            button: dynamic URL, order status page
 *   cart_reminder     Marketing   APPROVED   {{1}} name, {{2}} total
 *                                            button 0: dynamic URL, checkout recovery
 *                                            button 1: static URL, customer care chat
 *   order_dispatched  Utility     in review  {{1}} name, {{2}} order number, {{3}} AWB
 *                                            button: dynamic URL, order status page
 *
 * Note cart_reminder's second button. It is STATIC, so it carries no send-time value and
 * urlButton() below still addresses index 0. It points at elixirbeauty.com/whatsapp,
 * which is a Shopify URL redirect to wa.me/971567117700, because Meta rejects a wa.me
 * link in a template button outright ("Direct links to WhatsApp aren't allowed").
 *
 * What is still open: business verification was SUBMITTED AND REJECTED, which is why the
 * account is capped at one number and at roughly 2,000 new conversations a day. Fixing
 * that is a document re-submission in Security Centre, not a code change.
 */

const {
  WA_ENABLED = "false",
  WA_PHONE_NUMBER_ID = "",
  WA_TOKEN = "",
  WA_API_VERSION = "v21.0",
  WA_DRY_RUN = "true",

  // Template names as approved in WhatsApp Manager, with the language they were approved
  // in. A template approved in en_US will NOT send as "en".
  WA_TPL_ORDER = "",
  WA_TPL_ORDER_LANG = "en",
  WA_TPL_CART = "",
  WA_TPL_CART_LANG = "en",

  // The fixed part of the URL button, which must match the template exactly.
  WA_LINK_BASE = "https://www.elixirbeauty.com/",

  // Only used to recognise the store's other hostname in linkSuffix() below.
  SHOP = "nkqtxa-gi.myshopify.com",
} = process.env;

const on = (v) => String(v).toLowerCase() === "true";

function enabled() {
  return on(WA_ENABLED) && !!WA_PHONE_NUMBER_ID && !!WA_TOKEN;
}

/**
 * E.164 without the plus, which is what the API wants. Returns "" when there is nothing
 * usable, and the caller skips rather than guessing a country code: a wrong guess sends a
 * stranger someone else's order.
 *
 * Ten digits minimum, not eight. A real abandoned checkout carried the Bahrain number
 * 33119889, eight digits with no country code, which is a LOCAL number. Prefixed with
 * nothing it is not routable; prefixed with a guess it is somebody else. The shortest
 * plausible number that already carries a country code is ten digits, so anything shorter
 * is treated as missing and skipped.
 */
/* Dial codes for the countries this store actually ships to, used only to rescue a
 * number stored in national format. Deliberately short: an unlisted country is skipped
 * rather than guessed, because a wrong prefix is a stranger's phone. Add a row when a
 * new market opens. */
const DIAL = {
  AE: "971", SA: "966", BH: "973", KW: "965", OM: "968", QA: "974",
  EG: "20", JO: "962", LB: "961", IQ: "964",
  IN: "91", PK: "92", PH: "63", GB: "44", US: "1", CA: "1",
};

function normalise(raw, countryCode) {
  let digits = String(raw || "").replace(/[^\d]/g, "");
  if (!digits) return "";

  // 00 is the international dialling prefix, so 00971565819013 is the same number as
  // +971565819013 written another way. Drop it rather than reject it.
  if (digits.startsWith("00")) digits = digits.slice(2);

  const dial = DIAL[String(countryCode || "").toUpperCase()];

  // National format, either a single leading zero (0565819013 for a UAE mobile) or just
  // short (33119889 is how Shopify stored a real Bahrain number on an abandoned
  // checkout). Either way E.164 needs the country code in front. Only do this when the
  // ADDRESS tells us the country: guessing one sends the message to someone else.
  if (digits.startsWith("0")) {
    if (!dial) return "";
    digits = dial + digits.replace(/^0+/, "");
  } else if (digits.length < 10) {
    if (!dial || digits.startsWith(dial)) return "";
    digits = dial + digits;
  }

  if (digits.length < 10 || digits.length > 15) return "";
  if (digits.startsWith("0")) return "";
  return digits;
}

/** The part of a URL after WA_LINK_BASE, for a template's dynamic URL button. */
function linkSuffix(url) {
  const u = String(url || "");
  const base = String(WA_LINK_BASE);
  if (u.startsWith(base)) return u.slice(base.length);

  /* Shopify does not always hand back the primary domain. An order_status_url or an
   * abandonedCheckoutUrl can arrive on nkqtxa-gi.myshopify.com instead of
   * www.elixirbeauty.com, and the two serve the same path: the myshopify host redirects
   * to the storefront. Refusing those would silently drop the whole message, because a
   * template with a dynamic URL button cannot be sent without its button value.
   *
   * So accept either of the store's own hosts and rebuild the suffix from the path. Any
   * other host is still refused: the suffix is appended to OUR base, so a foreign host
   * would produce a link to a page that does not exist. */
  try {
    const parsed = new URL(u);
    const baseUrl = new URL(base);
    const ours = new Set([baseUrl.hostname, SHOP.toLowerCase()]);
    if (!ours.has(parsed.hostname.toLowerCase())) return null;
    if (!parsed.pathname.startsWith(baseUrl.pathname)) return null;
    return parsed.pathname.slice(baseUrl.pathname.length) + parsed.search;
  } catch (_) {
    // Not a URL at all.
    return null;
  }
}

const textParams = (values) => ({
  type: "body",
  parameters: values.map((v) => ({ type: "text", text: String(v == null ? "" : v) })),
});

const urlButton = (suffix) => ({
  type: "button",
  sub_type: "url",
  index: "0",
  parameters: [{ type: "text", text: String(suffix) }],
});

/**
 * @param {string} to       customer phone, any format
 * @param {string} template approved template name
 * @param {string} lang     the language code it was approved in
 * @param {string[]} body   values for {{1}}, {{2}}, ... in order
 * @param {string} [link]   full URL for the template's URL button, optional
 */
async function sendTemplate(to, template, lang, body, link) {
  if (!enabled()) return { ok: false, skipped: "WhatsApp is not configured" };
  if (!template) return { ok: false, skipped: "no template name set for this message" };

  const phone = normalise(to);
  if (!phone) return { ok: false, skipped: "no usable phone number" };

  const components = [];
  if (body && body.length) components.push(textParams(body));
  if (link) {
    const suffix = linkSuffix(link);
    if (suffix === null) return { ok: false, skipped: `link is not under ${WA_LINK_BASE}` };
    components.push(urlButton(suffix));
  }

  const payload = {
    messaging_product: "whatsapp",
    to: phone,
    type: "template",
    template: { name: template, language: { code: lang }, components },
  };

  if (on(WA_DRY_RUN)) {
    console.log(`whatsapp DRY RUN would send "${template}" to ${phone}`);
    return { ok: true, dryRun: true };
  }

  const r = await fetch(`https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const j = await r.json().catch(() => ({}));
  if (r.ok && j.messages?.length) return { ok: true, id: j.messages[0].id };

  // Meta's errors are specific and worth keeping whole: 131030 is "recipient not in the
  // allowed list", which is what the test number says for anyone not whitelisted, and
  // 132001 is a template name or language that does not match an approved one.
  const err = j.error || {};
  return { ok: false, error: `${err.code || r.status}: ${err.message || "send failed"}${err.error_data?.details ? " (" + err.error_data.details + ")" : ""}` };
}

/**
 * Ask Graph to describe the configured phone number, once at boot.
 *
 * This exists BECAUSE of dry run, not in spite of it. sendTemplate() returns before it
 * ever reaches Graph while WA_DRY_RUN is true, so a dry run proves the phone numbers, the
 * template names and the link suffixes and proves nothing whatsoever about the token.
 * Without this, a wrong or revoked token stays invisible until the first real send, where
 * it looks like "WhatsApp just doesn't work".
 *
 * It only reads, so it is safe to run on every boot, and it names the number out loud,
 * which is also the cheapest way to catch a WA_PHONE_NUMBER_ID left pointing at the old
 * test number after the real one is registered.
 */
async function check() {
  if (!enabled()) return { ok: false, skipped: "WhatsApp is not configured" };

  const fields = "display_phone_number,verified_name,quality_rating";
  const r = await fetch(
    `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_NUMBER_ID}?fields=${fields}`,
    { headers: { Authorization: `Bearer ${WA_TOKEN}` } }
  );
  const j = await r.json().catch(() => ({}));

  if (r.ok && j.id) {
    return { ok: true, number: j.display_phone_number, name: j.verified_name, quality: j.quality_rating };
  }

  // 190 is an expired or invalid token, 100 is usually a phone number ID that does not
  // exist or that this token cannot see. Never log the token itself.
  const err = j.error || {};
  return { ok: false, error: `${err.code || r.status}: ${err.message || "lookup failed"}` };
}

module.exports = {
  enabled,
  normalise,
  linkSuffix,
  sendTemplate,
  check,
  config: {
    orderTemplate: WA_TPL_ORDER, orderLang: WA_TPL_ORDER_LANG,
    cartTemplate: WA_TPL_CART, cartLang: WA_TPL_CART_LANG,
    dryRun: on(WA_DRY_RUN),
  },
};
