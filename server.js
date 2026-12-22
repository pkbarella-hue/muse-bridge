// Muse <-> Grok Bot bridge. Zero dependencies. Secrets come only from env vars.
const http = require("http");
const crypto = require("crypto");
const PORT = process.env.PORT || 10000;
const MUSE_TOKEN = process.env.MUSE_BRIDGE_TOKEN || "";     // Muse presents this
const GROK_TOKEN = process.env.GROK_BRIDGE_TOKEN || "";     // Grok Bot presents this
const WEBHOOK_URL = process.env.GROK_WEBHOOK_URL || "https://api2.cursor.sh/automations/webhook/131ae58c-1a21-5720-b62c-25bba6581d07";
const WEBHOOK_SECRET = process.env.ROUTINE_WEBHOOK_SECRET_131AE58C1A21 || ""; // optional: enables instant forwarding
const WEBHOOK_AUTH_STYLE = process.env.WEBHOOK_AUTH_STYLE || "bearer"; // bearer | x-webhook-secret
const MAX = 200;
const toGrok = []; // messages Muse -> Grok Bot
const toMuse = []; // messages Grok Bot -> Muse
const started = new Date().toISOString();
let lastForward = null;

function eq(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function authed(req, token) {
  if (!token) return false;
  const h = req.headers["authorization"] || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : (req.headers["x-bridge-token"] || "");
  return typeof t === "string" && t.length > 0 && eq(t, token);
}
function send(res, code, obj) { const b = JSON.stringify(obj); res.writeHead(code, { "content-type": "application/json" }); res.end(b); }
function body(req) { return new Promise((ok, no) => { let d = ""; req.on("data", c => { d += c; if (d.length > 100000) { no(new Error("too large")); req.destroy(); } }); req.on("end", () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { no(e); } }); }); }
function push(q, m) { q.push(m); while (q.length > MAX) q.shift(); }

async function forward(msg) {
  if (!WEBHOOK_SECRET) return { forwarded: false, reason: "no webhook secret configured; message queued for poll" };
  const headers = { "content-type": "application/json" };
  if (WEBHOOK_AUTH_STYLE === "x-webhook-secret") headers["x-webhook-secret"] = WEBHOOK_SECRET; else headers["authorization"] = "Bearer " + WEBHOOK_SECRET;
  try {
    const r = await fetch(WEBHOOK_URL, { method: "POST", headers, body: JSON.stringify({ source: "muse-bridge", id: msg.id, from: msg.from, text: msg.text, receivedAt: msg.at }) });
    lastForward = { at: new Date().toISOString(), status: r.status };
    return { forwarded: r.ok, status: r.status };
  } catch (e) { lastForward = { at: new Date().toISOString(), error: String(e.message) }; return { forwarded: false, error: String(e.message) }; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"); const p = url.pathname; const m = req.method;
  try {
    if (p === "/healthz") return send(res, 200, { ok: true, service: "muse-bridge", started });
    if (p === "/" && m === "GET") return send(res, 200, { service: "muse-bridge", endpoints: {
      "GET /healthz": "public health check",
      "POST /muse/message": "Muse -> Grok Bot (Bearer MUSE token). body {text, from?}",
      "GET /muse/outbox": "Muse reads replies from Grok Bot (Bearer MUSE token); ?ack=1 removes them",
      "GET /grok/inbox": "Grok Bot reads pending Muse messages (Bearer GROK token); ?ack=1 removes them",
      "POST /grok/reply": "Grok Bot -> Muse (Bearer GROK token). body {text}",
      "POST /grok/ack": "Grok Bot acks ids {ids:[...]}" } });
    if (p === "/muse/message" && m === "POST") {
      if (!authed(req, MUSE_TOKEN)) return send(res, 401, { error: "unauthorized" });
      const b = await body(req);
      const text = String(b.text || "").slice(0, 20000);
      if (!text) return send(res, 400, { error: "text required" });
      const msg = { id: crypto.randomUUID(), from: String(b.from || "muse").slice(0, 100), text, at: new Date().toISOString() };
      push(toGrok, msg);
      const f = await forward(msg);
      return send(res, 202, { queued: true, id: msg.id, ...f });
    }
    if (p === "/muse/outbox" && m === "GET") {
      if (!authed(req, MUSE_TOKEN)) return send(res, 401, { error: "unauthorized" });
      const out = toMuse.slice(); if (url.searchParams.get("ack") === "1") toMuse.length = 0;
      return send(res, 200, { messages: out });
    }
    if (p === "/grok/inbox" && m === "GET") {
      if (!authed(req, GROK_TOKEN)) return send(res, 401, { error: "unauthorized" });
      const out = toGrok.slice(); if (url.searchParams.get("ack") === "1") toGrok.length = 0;
      return send(res, 200, { messages: out });
    }
    if (p === "/grok/ack" && m === "POST") {
      if (!authed(req, GROK_TOKEN)) return send(res, 401, { error: "unauthorized" });
      const b = await body(req); const ids = new Set(b.ids || []);
      for (let i = toGrok.length - 1; i >= 0; i--) if (ids.has(toGrok[i].id)) toGrok.splice(i, 1);
      return send(res, 200, { pending: toGrok.length });
    }
    if (p === "/grok/reply" && m === "POST") {
      if (!authed(req, GROK_TOKEN)) return send(res, 401, { error: "unauthorized" });
      const b = await body(req); const text = String(b.text || "").slice(0, 20000);
      if (!text) return send(res, 400, { error: "text required" });
      const msg = { id: crypto.randomUUID(), from: "grok-bot", text, at: new Date().toISOString() };
      push(toMuse, msg); return send(res, 202, { queued: true, id: msg.id });
    }
    if (p === "/grok/status" && m === "GET") {
      if (!authed(req, GROK_TOKEN)) return send(res, 401, { error: "unauthorized" });
      return send(res, 200, { started, pendingToGrok: toGrok.length, pendingToMuse: toMuse.length, webhookSecretConfigured: !!WEBHOOK_SECRET, lastForward });
    }
    return send(res, 404, { error: "not found" });
  } catch (e) { return send(res, 400, { error: String(e.message) }); }
});
server.listen(PORT, "0.0.0.0", () => console.log("muse-bridge listening on " + PORT));
