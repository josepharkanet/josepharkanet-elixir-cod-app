"use strict";
/**
 * Send mail through Microsoft Graph, as the store's own mailbox.
 *
 * Why not SMTP: elixirbeauty.com runs on Microsoft 365 (MX points at
 * elixirbeauty-com.mail.protection.outlook.com). Microsoft's docs say SMTP AUTH with a
 * username and password is announced for retirement, and that tenant security defaults
 * disable SMTP AUTH outright, which is the default for a tenant. Graph is the path
 * Microsoft points at, and it is less code than the SMTP client: one token call and one
 * POST, both with fetch.
 *
 * It is also the same shape as the Shopify auth already in server.js: a client
 * credentials grant, cached until it expires.
 *
 * mailer.js is kept for SMTP, for a mailbox that is not on Microsoft 365. MAIL_PROVIDER
 * chooses between them.
 *
 * Two things Graph cannot do that the SMTP path can:
 *   - internetMessageHeaders only accepts headers beginning with "x-", so the
 *     List-Unsubscribe header cannot be set. The visible opt-out link in the body still
 *     works; what is lost is the one-click unsubscribe button Gmail puts in its own UI.
 *   - the message carries one body, so there is no plain-text alternative part.
 */

const {
  GRAPH_TENANT_ID = "",
  GRAPH_CLIENT_ID = "",
  GRAPH_CLIENT_SECRET = "",
} = process.env;

let cachedToken = null;
let cachedExp = 0;

async function getToken() {
  const now = Date.now();
  if (cachedToken && now < cachedExp - 60000) return cachedToken;
  if (!GRAPH_TENANT_ID || !GRAPH_CLIENT_ID || !GRAPH_CLIENT_SECRET) {
    throw new Error("Graph is not configured (GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET)");
  }

  const body = new URLSearchParams({
    client_id: GRAPH_CLIENT_ID,
    client_secret: GRAPH_CLIENT_SECRET,
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  });

  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(GRAPH_TENANT_ID)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) {
    // j.error_description names the real cause (consent not granted, wrong secret, and so
    // on). It does not contain the secret itself.
    throw new Error("Graph token failed: " + (j.error_description || j.error || r.status));
  }
  cachedToken = j.access_token;
  cachedExp = now + (Number(j.expires_in) || 3600) * 1000;
  return cachedToken;
}

/**
 * @param {object} cfg  from (the mailbox to send as), fromName, replyTo
 * @param {object} msg  to, subject, html
 */
async function sendMail(cfg, msg) {
  if (!cfg.from) throw new Error("MAIL_FROM is required: Graph sends as a named mailbox");
  const token = await getToken();

  const payload = {
    message: {
      subject: msg.subject,
      body: { contentType: "HTML", content: msg.html },
      toRecipients: [{ emailAddress: { address: msg.to } }],
      from: { emailAddress: { address: cfg.from, name: cfg.fromName || undefined } },
    },
    // These are reminders, not correspondence. Keeping them out of Sent Items stops the
    // mailbox filling with one copy per abandoned cart.
    saveToSentItems: false,
  };
  if (msg.replyTo) payload.message.replyTo = [{ emailAddress: { address: msg.replyTo } }];

  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(cfg.from)}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (r.status === 202) return { ok: true };

  const detail = await r.text().catch(() => "");
  if (r.status === 403) {
    throw new Error(
      "Graph refused (403). Usually Mail.Send application permission is missing or not admin consented, " +
      "or an Application Access Policy excludes this mailbox. " + detail.slice(0, 300)
    );
  }
  throw new Error(`Graph sendMail ${r.status}: ${detail.slice(0, 300)}`);
}

function configured() {
  return !!(GRAPH_TENANT_ID && GRAPH_CLIENT_ID && GRAPH_CLIENT_SECRET);
}

module.exports = { sendMail, configured };
