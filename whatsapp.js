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
 * Status as of 1 Dec 2026: the WhatsApp Business Account (1840784297338243) has one
 * number registered, +1 555-453-3033, which is Meta's free TEST number. It reaches only
 * up to five recipients whitelisted in WhatsApp Manager, and there are zero approved
 * templates. So this is wired and waiting rather than live.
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
  // Not under the expected base. Sending the whole URL as the suffix would produce a
  // broken link, so say so rather than send something that 404s.
  return null;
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

module.exports = {
  enabled,
  normalise,
  linkSuffix,
  sendTemplate,
  config: {
    orderTemplate: WA_TPL_ORDER, orderLang: WA_TPL_ORDER_LANG,
    cartTemplate: WA_TPL_CART, cartLang: WA_TPL_CART_LANG,
    dryRun: on(WA_DRY_RUN),
  },
};
