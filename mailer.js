"use strict";
/**
 * Minimal SMTP client. No dependencies, to match the rest of this service.
 *
 * Why hand-rolled rather than nodemailer: this app ships with zero dependencies and runs
 * from a two-line Dockerfile. One outbound mail a day does not justify a dependency tree,
 * and SMTP submission is a small protocol once you ignore the parts a submission client
 * never needs (no relaying, no DSN, one recipient).
 *
 * Supports both submission styles:
 *   port 465  implicit TLS, encrypted from the first byte
 *   port 587  plain connect, then STARTTLS to upgrade
 * Anything else is treated as 587-style. Plain unencrypted sending is refused outright,
 * because the password would cross the wire in base64.
 *
 * Arabic is handled by sending the body base64 encoded as UTF-8 and by RFC 2047 encoding
 * the subject. Both are required: a raw UTF-8 subject line is not legal in a header, and
 * 8-bit bodies are rejected or mangled by some relays.
 */

const net = require("net");
const tls = require("tls");

const CRLF = "\r\n";

/** Read one SMTP reply. Multi-line replies repeat the code with a hyphen until the last. */
function readReply(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(CRLF).filter(Boolean);
      const last = lines[lines.length - 1];
      // A final line is "250 text". A continuation is "250-text".
      if (!last || !/^\d{3}[ ]/.test(last)) return;
      cleanup();
      const code = Number(last.slice(0, 3));
      resolve({ code, text: buf.trim() });
    };
    const onError = (err) => { cleanup(); reject(err); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("SMTP timeout waiting for reply")); }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
    }
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

async function cmd(socket, line, expect, timeoutMs) {
  if (line !== null) socket.write(line + CRLF);
  const reply = await readReply(socket, timeoutMs);
  if (!expect.includes(reply.code)) {
    // Never echo the command back: AUTH lines carry the password.
    throw new Error(`SMTP ${reply.code}: ${reply.text.split(CRLF)[0]}`);
  }
  return reply;
}

/** RFC 2047 for any header value that is not plain ASCII. */
function encodeHeader(value) {
  const s = String(value == null ? "" : value);
  if (/^[\x20-\x7E]*$/.test(s)) return s;
  return "=?UTF-8?B?" + Buffer.from(s, "utf8").toString("base64") + "?=";
}

/** An address as a header: display name encoded, address left alone. */
function addressHeader(address, name) {
  if (!name) return address;
  return `${encodeHeader(name)} <${address}>`;
}

function base64Body(text) {
  // 76-character lines, as the MIME spec requires.
  return (Buffer.from(String(text), "utf8").toString("base64").match(/.{1,76}/g) || []).join(CRLF);
}

/**
 * Send one message.
 *
 * @param {object} cfg   host, port, user, pass, from, fromName
 * @param {object} msg   to, subject, html, text, replyTo, listUnsubscribe
 */
async function sendMail(cfg, msg) {
  const port = Number(cfg.port || 465);
  const timeoutMs = Number(cfg.timeoutMs || 20000);
  const implicitTls = port === 465;

  if (!cfg.host || !cfg.user || !cfg.pass || !cfg.from) {
    throw new Error("SMTP is not configured (host, user, pass and from are all required)");
  }

  let socket = implicitTls
    ? tls.connect({ host: cfg.host, port, servername: cfg.host })
    : net.connect({ host: cfg.host, port });

  await new Promise((resolve, reject) => {
    const ok = () => { socket.removeListener("error", bad); resolve(); };
    const bad = (e) => { socket.removeListener(implicitTls ? "secureConnect" : "connect", ok); reject(e); };
    socket.once(implicitTls ? "secureConnect" : "connect", ok);
    socket.once("error", bad);
  });
  socket.setTimeout(timeoutMs);

  try {
    await cmd(socket, null, [220], timeoutMs);                 // server greeting
    await cmd(socket, `EHLO ${cfg.heloName || "localhost"}`, [250], timeoutMs);

    if (!implicitTls) {
      await cmd(socket, "STARTTLS", [220], timeoutMs);
      socket = await new Promise((resolve, reject) => {
        const upgraded = tls.connect({ socket, servername: cfg.host }, () => resolve(upgraded));
        upgraded.once("error", reject);
      });
      socket.setTimeout(timeoutMs);
      await cmd(socket, `EHLO ${cfg.heloName || "localhost"}`, [250], timeoutMs);
    }

    // AUTH LOGIN rather than PLAIN: more widely accepted by hosted providers.
    await cmd(socket, "AUTH LOGIN", [334], timeoutMs);
    await cmd(socket, Buffer.from(cfg.user, "utf8").toString("base64"), [334], timeoutMs);
    await cmd(socket, Buffer.from(cfg.pass, "utf8").toString("base64"), [235], timeoutMs);

    await cmd(socket, `MAIL FROM:<${cfg.from}>`, [250], timeoutMs);
    await cmd(socket, `RCPT TO:<${msg.to}>`, [250, 251], timeoutMs);
    await cmd(socket, "DATA", [354], timeoutMs);

    const boundary = "elx_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    const headers = [
      `From: ${addressHeader(cfg.from, cfg.fromName)}`,
      `To: <${msg.to}>`,
      `Subject: ${encodeHeader(msg.subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${boundary}@${cfg.from.split("@")[1]}>`,
      "MIME-Version: 1.0",
    ];
    if (msg.replyTo) headers.push(`Reply-To: ${msg.replyTo}`);
    if (msg.listUnsubscribe) {
      // Gmail and Outlook surface this as a one-click unsubscribe in their own UI.
      headers.push(`List-Unsubscribe: <${msg.listUnsubscribe}>`);
      headers.push("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    }
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);

    const body = [
      "",
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      base64Body(msg.text || ""),
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      base64Body(msg.html || ""),
      `--${boundary}--`,
      "",
    ];

    // Dot-stuffing: a line that is a single dot would otherwise end the message early.
    const data = headers.concat(body).join(CRLF).replace(/\r\n\./g, "\r\n..");
    socket.write(data + CRLF + "." + CRLF);
    await cmd(socket, null, [250], timeoutMs);

    try { await cmd(socket, "QUIT", [221], 5000); } catch (_) { /* the message is already accepted */ }
    return { ok: true };
  } finally {
    try { socket.end(); socket.destroy(); } catch (_) {}
  }
}

module.exports = { sendMail, encodeHeader };
