/**
 * withYou HQ — Standalone Command Center (_worker.js) v1
 * - Shares WITHYOU_KV with the main withYou app
 * - Two-way Twilio SMS Yes / No / Edit approvals (/api/sms/webhook)
 * - Edit-to-Learn AI memory (hq:learned_rules)
 * - Real-dollar daily & monthly Profit / API Cost / Guest Usage tracker
 * - Commercials Uploader (R2 or URL) + Auto-Published Public Showcase (/watch)
 * - Member Email & Newsletter Composer via Resend API
 * - Signal-Only AI Ad & Growth Advisor with Hard Spend Caps
 */

const MODEL_FALLBACK_CHAIN = [
  "gemini-2.5-flash",
  "gemini-2.0-flash",
  "gemini-3-flash-preview"
];

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*"
    }
  });
}

function xmlResponse(xml, status = 200) {
  return new Response(xml, {
    status,
    headers: { "Content-Type": "text/xml; charset=utf-8" }
  });
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function randomId(prefix = "id") {
  const arr = new Uint8Array(4);
  crypto.getRandomValues(arr);
  const hex = Array.from(arr).map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `${prefix}-${hex}`;
}

function randomToken() {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(b => b.toString(16).padStart(2, "0")).join("");
}

function todayKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function monthKey() {
  return new Date().toISOString().slice(0, 7); // YYYY-MM
}

/* ==================== KV HELPERS ==================== */
async function kvGetJson(env, key, fallback) {
  if (!env.WITHYOU_KV) return fallback;
  try {
    const val = await env.WITHYOU_KV.get(key, "json");
    return val !== null && val !== undefined ? val : fallback;
  } catch (_) {
    return fallback;
  }
}

async function kvPutJson(env, key, value, opts = undefined) {
  if (!env.WITHYOU_KV) return;
  await env.WITHYOU_KV.put(key, JSON.stringify(value), opts);
}

async function getSettings(env) {
  const def = {
    appUrl: "https://can-help-studio.pages.dev",
    dailyCap: 20,
    monthlyCap: 200,
    maxCpa: 4.5,
    autoTextAds: true
  };
  const saved = await kvGetJson(env, "hq:settings", {});
  return { ...def, ...(saved || {}) };
}

async function getLearnedRules(env) {
  const rules = await kvGetJson(env, "hq:learned_rules", []);
  return Array.isArray(rules) ? rules : [];
}

async function getQueue(env) {
  const q = await kvGetJson(env, "hq:queue", []);
  return Array.isArray(q) ? q : [];
}

async function getCommercials(env) {
  const list = await kvGetJson(env, "hq:commercials", []);
  return Array.isArray(list) ? list : [];
}

function emptyMetricBucket() {
  return {
    revenue: 0,
    adSpend: 0,
    elevenLabsChars: 0,
    geminiCalls: 0,
    hereCalls: 0,
    guestVisits: 0,
    tabs: { drive: 0, errands: 0, books: 0, companion: 0, settings: 0, shop: 0 },
    refs: {}
  };
}

function calcCostsFromBucket(b) {
  const elevenCost = (Number(b.elevenLabsChars || 0) / 1000) * 0.11; // Flash v2.5 ~$0.11 / 1k chars
  const geminiCost = Number(b.geminiCalls || 0) * 0.0005;           // Flash ~$0.0005 / call
  const hereCost = Number(b.hereCalls || 0) * 0.0008;               // HERE ~$0.0008 / call
  const apiCost = Number((elevenCost + geminiCost + hereCost).toFixed(4));
  const adSpend = Number(b.adSpend || 0);
  const revenue = Number(b.revenue || 0);
  const profit = Number((revenue - apiCost - adSpend).toFixed(2));
  return {
    revenue: Number(revenue.toFixed(2)),
    adSpend: Number(adSpend.toFixed(2)),
    elevenCost: Number(elevenCost.toFixed(4)),
    geminiCost: Number(geminiCost.toFixed(4)),
    hereCost: Number(hereCost.toFixed(4)),
    apiCost: Number(apiCost.toFixed(2)),
    profit
  };
}

/* ==================== AUTH ==================== */
async function requireHqAuth(request, env) {
  if (!env.WITHYOU_KV) return { ok: true, devMode: true };
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;
  const session = await kvGetJson(env, `hq:session:${token}`, null);
  return session ? { ...session, token } : null;
}

async function handleLogin(request, env) {
  const body = await request.json();
  const password = String(body.password || "");
  const expected = env.HQ_PASSWORD || env.ADMIN_PASSWORD || "";
  if (!expected) {
    return jsonResponse({ error: "ADMIN_PASSWORD (or HQ_PASSWORD) secret is not set in Cloudflare Pages." }, 500);
  }
  if (password !== expected) {
    return jsonResponse({ error: "Incorrect password." }, 401);
  }
  const token = randomToken();
  if (env.WITHYOU_KV) {
    await kvPutJson(env, `hq:session:${token}`, { createdAt: Date.now() }, { expirationTtl: 60 * 60 * 24 * 30 });
  }
  return jsonResponse({ token });
}

/* ==================== GEMINI AI + EDIT-TO-LEARN ==================== */
async function callGemini(env, systemInstruction, userPrompt, maxTokens = 500) {
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }
  const models = env.GEMINI_MODEL
    ? [env.GEMINI_MODEL, ...MODEL_FALLBACK_CHAIN.filter(m => m !== env.GEMINI_MODEL)]
    : MODEL_FALLBACK_CHAIN;

  let lastErr = "No Gemini model responded.";
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.75, maxOutputTokens: maxTokens }
      })
    });
    if (res.ok) {
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text).join("")?.trim();
      if (text) return text;
    } else {
      lastErr = `HTTP ${res.status} on ${model}`;
    }
  }
  throw new Error(lastErr);
}

async function learnFromFeedback(env, { type, originalText, editedText, decision, note }) {
  if (!env.GEMINI_API_KEY) return null;
  try {
    const prompt = decision === "edit"
      ? `The founder edited a ${type} draft.\nOriginal:\n${originalText}\n\nFounder's Edit:\n${editedText}\n\nExtract ONE short, actionable preference rule (max 18 words) describing what the founder prefers so future drafts match their voice.`
      : `The founder REJECTED a ${type} draft.\nDraft:\n${originalText}\nReason: ${note || "Not specified"}\n\nExtract ONE short rule (max 18 words) to avoid this mistake in future drafts.`;
    const ruleText = await callGemini(
      env,
      "You are a concise preference-learning assistant. Return ONLY a single plain-text sentence with no quotes or bullet points.",
      prompt,
      80
    );
    const clean = ruleText.replace(/^["'\-\*\s]+|["'\s]+$/g, "").trim();
    if (!clean) return null;
    const rules = await getLearnedRules(env);
    rules.unshift({ id: randomId("rule"), rule: clean, source: decision, createdAt: Date.now() });
    await kvPutJson(env, "hq:learned_rules", rules.slice(0, 40));
    return clean;
  } catch (_) {
    return null;
  }
}

/* ==================== EXTERNAL INTEGRATIONS ==================== */
async function sendTwilioSms(env, bodyText, toNumber = null) {
  const sid = env.TWILIO_ACCOUNT_SID;
  const token = env.TWILIO_AUTH_TOKEN;
  const from = env.TWILIO_FROM_NUMBER;
  const to = toNumber || env.ADMIN_PHONE;
  if (!sid || !token || !from || !to) {
    return { sent: false, reason: "Twilio secrets (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, ADMIN_PHONE) not set." };
  }
  const form = new URLSearchParams();
  form.set("To", to);
  form.set("From", from);
  form.set("Body", bodyText.slice(0, 1500));
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${sid}:${token}`),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: form.toString()
  });
  if (!res.ok) {
    const err = await res.text();
    return { sent: false, reason: `Twilio HTTP ${res.status}: ${err.slice(0, 120)}` };
  }
  return { sent: true };
}

async function sendResendEmail(env, { toList, subject, bodyText }) {
  if (!env.RESEND_API_KEY) {
    return { sent: false, reason: "RESEND_API_KEY not configured." };
  }
  const from = env.RESEND_FROM || "withYou <hello@drdirt.earth>";
  const recipients = (Array.isArray(toList) ? toList : [toList]).filter(Boolean);
  if (!recipients.length) return { sent: false, reason: "No recipients." };

  const html = `<div style="font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#1a241e;line-height:1.55;">
    <div style="background:#134e2a;color:#fff;padding:16px 20px;border-radius:12px 12px 0 0;font-weight:800;font-size:18px;">withYou</div>
    <div style="background:#ffffff;border:1px solid #dfe6e1;border-top:none;padding:20px;border-radius:0 0 12px 12px;white-space:pre-line;">${escapeHtml(bodyText)}</div>
  </div>`;

  let sentCount = 0;
  for (const to of recipients) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ from, to: [to], subject, html, text: bodyText })
    });
    if (res.ok) sentCount += 1;
  }
  return { sent: sentCount > 0, count: sentCount, total: recipients.length };
}

async function executeSocialPost(env, item) {
  // 1. Optional Make/Zapier/Buffer webhook for TikTok/IG/FB multi-posting
  if (env.SOCIAL_WEBHOOK_URL) {
    const res = await fetch(env.SOCIAL_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platform: item.platform || "all",
        caption: item.body,
        title: item.title,
        videoUrl: item.meta?.videoUrl || "",
        refLink: item.meta?.refLink || ""
      })
    });
    return { posted: res.ok, provider: "webhook" };
  }
  // 2. Direct Meta Facebook Page post if configured
  if (env.META_PAGE_ID && env.META_ACCESS_TOKEN) {
    const params = new URLSearchParams();
    params.set("message", item.body);
    if (item.meta?.refLink) params.set("link", item.meta.refLink);
    params.set("access_token", env.META_ACCESS_TOKEN);
    const res = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(env.META_PAGE_ID)}/feed`, {
      method: "POST",
      body: params
    });
    return { posted: res.ok, provider: "meta" };
  }
  return { posted: false, reason: "Approved & saved. Add SOCIAL_WEBHOOK_URL or META_PAGE_ID + META_ACCESS_TOKEN to auto-publish." };
}

async function recordFinanceDelta(env, { revenueDelta = 0, adSpendDelta = 0 }) {
  const dKey = `hq:metrics:${todayKey()}`;
  const mKey = `hq:metrics:${monthKey()}`;
  const day = { ...emptyMetricBucket(), ...(await kvGetJson(env, dKey, {})) };
  const mon = { ...emptyMetricBucket(), ...(await kvGetJson(env, mKey, {})) };
  day.revenue = Number((Number(day.revenue || 0) + revenueDelta).toFixed(2));
  day.adSpend = Number((Number(day.adSpend || 0) + adSpendDelta).toFixed(2));
  mon.revenue = Number((Number(mon.revenue || 0) + revenueDelta).toFixed(2));
  mon.adSpend = Number((Number(mon.adSpend || 0) + adSpendDelta).toFixed(2));
  await kvPutJson(env, dKey, day);
  await kvPutJson(env, mKey, mon);
}

/* ==================== EXECUTE APPROVED ITEM ==================== */
async function executeApprovedItem(env, item) {
  if (item.type === "ad_spend") {
    const settings = await getSettings(env);
    const amount = Math.max(0, Number(item.meta?.amount || 0));
    const day = { ...emptyMetricBucket(), ...(await kvGetJson(env, `hq:metrics:${todayKey()}`, {})) };
    const mon = { ...emptyMetricBucket(), ...(await kvGetJson(env, `hq:metrics:${monthKey()}`, {})) };
    if (Number(day.adSpend || 0) + amount > Number(settings.dailyCap || 20)) {
      return { ok: false, note: `Blocked by daily spend cap ($${settings.dailyCap}/day).` };
    }
    if (Number(mon.adSpend || 0) + amount > Number(settings.monthlyCap || 200)) {
      return { ok: false, note: `Blocked by monthly spend cap ($${settings.monthlyCap}/mo).` };
    }
    await recordFinanceDelta(env, { adSpendDelta: amount });
    if (env.AD_WEBHOOK_URL) {
      await fetch(env.AD_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "launch_ad", amount, item })
      }).catch(() => {});
      return { ok: true, note: `Ad spend ($${amount.toFixed(2)}) approved & sent to ad automation.` };
    }
    return { ok: true, note: `Ad spend ($${amount.toFixed(2)}) approved & logged to today's P&L.` };
  }

  if (item.type === "email" || item.type === "newsletter") {
    const members = await getAllMemberEmails(env);
    const recipients = Array.isArray(item.meta?.recipients) && item.meta.recipients.length
      ? item.meta.recipients
      : members.map(m => m.email);
    const res = await sendResendEmail(env, {
      toList: recipients,
      subject: item.title || "Update from withYou",
      bodyText: item.body
    });
    if (res.sent) return { ok: true, note: `Sent to ${res.count}/${res.total} recipient(s) via Resend.` };
    return { ok: true, note: `Approved (${res.reason})` };
  }

  if (item.type === "social_post") {
    const res = await executeSocialPost(env, item);
    if (res.posted) return { ok: true, note: `Published automatically via ${res.provider}!` };
    return { ok: true, note: res.reason };
  }

  return { ok: true, note: "Approved & logged." };
}

async function getAllMemberEmails(env) {
  const list = [];
  const seen = new Set();
  if (env.WITHYOU_KV) {
    try {
      const keys = await env.WITHYOU_KV.list({ prefix: "user:" });
      for (const k of (keys.keys || [])) {
        const rec = await kvGetJson(env, k.name, null);
        if (rec && rec.email && !seen.has(rec.email.toLowerCase())) {
          seen.add(rec.email.toLowerCase());
          list.push({
            name: rec.name || "Member",
            email: rec.email,
            source: "account",
            credits: Number(rec.profile?.minutesBalance || 0),
            plan: rec.profile?.activePlan || "Free",
            cloneExpiresAt: rec.profile?.cloneExpiresAt || null
          });
        }
      }
    } catch (_) {}
  }
  const subs = await kvGetJson(env, "hq:subscribers", []);
  for (const s of (Array.isArray(subs) ? subs : [])) {
    const em = String(s.email || "").toLowerCase();
    if (em && !seen.has(em)) {
      seen.add(em);
      list.push({ name: s.name || "Subscriber", email: s.email, source: "newsletter", credits: 0, plan: "Subscriber" });
    }
  }
  return list;
}

/* ==================== PUBLIC /watch COMMERCIALS PAGE ==================== */
async function renderPublicWatchPage(request, env) {
  const commercials = (await getCommercials(env)).filter(c => c.published);
  const settings = await getSettings(env);
  const appUrl = (settings.appUrl || "https://can-help-studio.pages.dev").replace(/\/$/, "");

  const cardsHtml = commercials.length
    ? commercials.map(c => {
        const link = `${appUrl}/?ref=${encodeURIComponent(c.refSlug || c.id)}`;
        const videoEl = c.videoUrl
          ? `<video controls playsinline preload="metadata" src="${escapeHtml(c.videoUrl)}" style="width:100%;border-radius:12px;background:#000;max-height:420px;"></video>`
          : `<div style="padding:36px;text-align:center;background:#e9f7ee;border-radius:12px;color:#134e2a;font-weight:700;">Video coming soon</div>`;
        return `
          <article style="background:#fff;border:1px solid #dfe6e1;border-radius:16px;padding:16px;margin-bottom:18px;box-shadow:0 2px 10px rgba(13,58,31,0.06);">
            ${videoEl}
            <h2 style="margin:12px 0 4px;color:#134e2a;font-size:1.15rem;">${escapeHtml(c.title)}</h2>
            <p style="margin:0 0 12px;color:#5d6c63;font-size:0.92rem;line-height:1.45;">${escapeHtml(c.hook || "")}</p>
            <a href="${escapeHtml(link)}" style="display:inline-block;background:#1e8747;color:#fff;text-decoration:none;font-weight:700;padding:10px 18px;border-radius:10px;">Try withYou Now →</a>
          </article>
        `;
      }).join("")
    : `<div style="background:#fff;border:1px solid #dfe6e1;border-radius:16px;padding:24px;text-align:center;color:#5d6c63;">Commercials are launching soon.</div>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>withYou — Commercials &amp; Stories</title>
  <meta name="theme-color" content="#134e2a" />
</head>
<body style="margin:0;background:#f7f8f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1a241e;">
  <header style="background:#134e2a;color:#fff;padding:16px 20px;display:flex;align-items:center;justify-content:space-between;">
    <strong style="font-size:1.25rem;">withYou</strong>
    <a href="${escapeHtml(appUrl)}" style="background:#fff;color:#134e2a;text-decoration:none;font-weight:700;padding:7px 14px;border-radius:9px;font-size:0.88rem;">Open App</a>
  </header>
  <main style="max-width:680px;margin:20px auto;padding:0 14px 40px;">
    <h1 style="margin:0 0 6px;color:#134e2a;font-size:1.45rem;">Together, Even on Different Clocks</h1>
    <p style="margin:0 0 18px;color:#5d6c63;">Watch how families use withYou for personalized voice navigation, storybooks, and everyday check-ins.</p>
    ${cardsHtml}
  </main>
</body>
</html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/* ==================== MAIN ROUTER ==================== */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization"
        }
      });
    }

    // Public routes
    if (url.pathname === "/watch") return renderPublicWatchPage(request, env);

    if (url.pathname.startsWith("/media/") && env.WITHYOU_MEDIA) {
      const key = decodeURIComponent(url.pathname.slice(7));
      const obj = await env.WITHYOU_MEDIA.get(key);
      if (!obj) return new Response("Not Found", { status: 404 });
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set("Cache-Control", "public, max-age=31536000");
      return new Response(obj.body, { headers });
    }

    // Twilio Two-Way SMS Webhook (YES / NO / EDIT: ...)
    if (url.pathname === "/api/sms/webhook" && request.method === "POST") {
      const form = await request.formData();
      const from = String(form.get("From") || "").trim();
      const bodyRaw = String(form.get("Body") || "").trim();
      if (env.ADMIN_PHONE && from && from.replace(/\D/g, "") !== String(env.ADMIN_PHONE).replace(/\D/g, "")) {
        return xmlResponse(`<Response><Message>Unauthorized number.</Message></Response>`);
      }

      const queue = await getQueue(env);
      const pending = queue.filter(i => i.status === "pending");
      if (!pending.length) {
        return xmlResponse(`<Response><Message>withYou HQ: No pending items right now.</Message></Response>`);
      }

      // Optional #ID targeting, otherwise picks newest pending item
      const idMatch = bodyRaw.match(/#([A-Z0-9\-]+)/i);
      const target = idMatch
        ? pending.find(i => i.id.toUpperCase().includes(idMatch[1].toUpperCase())) || pending[0]
        : pending[0];

      const cleaned = bodyRaw.replace(/#[A-Z0-9\-]+/i, "").trim();
      const upper = cleaned.toUpperCase();

      if (upper.startsWith("YES") || upper === "Y" || upper === "APPROVE") {
        const res = await executeApprovedItem(env, target);
        target.status = res.ok ? "approved" : "pending";
        target.resultNote = res.note;
        target.decidedAt = Date.now();
        await kvPutJson(env, "hq:queue", queue);
        return xmlResponse(`<Response><Message>${escapeXml(`withYou HQ: Approved "${target.title}". ${res.note}`)}</Message></Response>`);
      }

      if (upper.startsWith("NO") || upper === "N" || upper === "REJECT") {
        const reason = cleaned.replace(/^(NO|REJECT)\s*:?\s*/i, "").trim();
        target.status = "rejected";
        target.resultNote = reason || "Rejected via SMS";
        target.decidedAt = Date.now();
        await kvPutJson(env, "hq:queue", queue);
        const learned = await learnFromFeedback(env, {
          type: target.type,
          originalText: target.body,
          decision: "no",
          note: reason
        });
        const learnNote = learned ? ` Learned: "${learned}"` : "";
        return xmlResponse(`<Response><Message>${escapeXml(`withYou HQ: Rejected "${target.title}".${learnNote}`)}</Message></Response>`);
      }

      if (upper.startsWith("EDIT")) {
        const editedBody = cleaned.replace(/^EDIT\s*:?\s*/i, "").trim();
        if (!editedBody) {
          return xmlResponse(`<Response><Message>Reply with EDIT: followed by your updated text.</Message></Response>`);
        }
        const orig = target.body;
        target.body = editedBody;
        const res = await executeApprovedItem(env, target);
        target.status = res.ok ? "approved" : "pending";
        target.resultNote = `Edited via SMS. ${res.note}`;
        target.decidedAt = Date.now();
        await kvPutJson(env, "hq:queue", queue);
        const learned = await learnFromFeedback(env, {
          type: target.type,
          originalText: orig,
          editedText: editedBody,
          decision: "edit"
        });
        const learnNote = learned ? ` Learned: "${learned}"` : "";
        return xmlResponse(`<Response><Message>${escapeXml(`withYou HQ: Updated & approved "${target.title}".${learnNote}`)}</Message></Response>`);
      }

      return xmlResponse(`<Response><Message>${escapeXml(`withYou HQ: Reply YES, NO, or EDIT: <new text> for "${target.title}".`)}</Message></Response>`);
    }

    // Square payment webhook (auto-logs daily & monthly revenue)
    if (url.pathname === "/api/webhooks/square" && request.method === "POST") {
      try {
        const payload = await request.json();
        const cents = Number(payload?.data?.object?.payment?.amount_money?.amount || 0);
        if (cents > 0) {
          await recordFinanceDelta(env, { revenueDelta: cents / 100 });
        }
        return jsonResponse({ ok: true });
      } catch (_) {
        return jsonResponse({ ok: false }, 400);
      }
    }

    // Login endpoint
    if (url.pathname === "/api/hq/login" && request.method === "POST") {
      return handleLogin(request, env);
    }

    // All /api/hq/* routes below require auth
    if (url.pathname.startsWith("/api/hq/")) {
      const session = await requireHqAuth(request, env);
      if (!session) return jsonResponse({ error: "Unauthorized" }, 401);

      if (url.pathname === "/api/hq/status" && request.method === "GET") {
        return jsonResponse({
          kv: Boolean(env.WITHYOU_KV),
          gemini: Boolean(env.GEMINI_API_KEY),
          twilio: Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER && env.ADMIN_PHONE),
          resend: Boolean(env.RESEND_API_KEY),
          meta: Boolean((env.META_PAGE_ID && env.META_ACCESS_TOKEN) || env.SOCIAL_WEBHOOK_URL),
          r2: Boolean(env.WITHYOU_MEDIA)
        });
      }

      if (url.pathname === "/api/hq/metrics" && request.method === "GET") {
        const dKey = `hq:metrics:${todayKey()}`;
        const mKey = `hq:metrics:${monthKey()}`;
        const day = { ...emptyMetricBucket(), ...(await kvGetJson(env, dKey, {})) };
        const mon = { ...emptyMetricBucket(), ...(await kvGetJson(env, mKey, {})) };
        return jsonResponse({
          todayKey: todayKey(),
          monthKey: monthKey(),
          today: { ...day, finance: calcCostsFromBucket(day) },
          month: { ...mon, finance: calcCostsFromBucket(mon) }
        });
      }

      if (url.pathname === "/api/hq/log-finance" && request.method === "POST") {
        const body = await request.json();
        await recordFinanceDelta(env, {
          revenueDelta: Number(body.revenue || 0),
          adSpendDelta: Number(body.adSpend || 0)
        });
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/api/hq/queue" && request.method === "GET") {
        return jsonResponse({ items: await getQueue(env) });
      }

      if (url.pathname === "/api/hq/queue" && request.method === "POST") {
        const body = await request.json();
        const queue = await getQueue(env);
        const item = {
          id: randomId("Q"),
          type: body.type || "idea",
          title: String(body.title || "Approval Needed").trim(),
          body: String(body.body || "").trim(),
          platform: body.platform || "",
          meta: body.meta || {},
          status: "pending",
          createdAt: Date.now()
        };
        queue.unshift(item);
        await kvPutJson(env, "hq:queue", queue.slice(0, 80));

        const settings = await getSettings(env);
        if (body.sendSms || (item.type === "ad_spend" && settings.autoTextAds)) {
          const smsText = `[withYou HQ #${item.id}] ${item.title}\n\n${item.body}\n\nReply YES, NO, or EDIT: <your change>`;
          await sendTwilioSms(env, smsText);
        }
        return jsonResponse({ item });
      }

      if (url.pathname === "/api/hq/queue/decide" && request.method === "POST") {
        const body = await request.json();
        const queue = await getQueue(env);
        const item = queue.find(i => i.id === body.id);
        if (!item) return jsonResponse({ error: "Item not found" }, 404);

        const decision = body.decision; // "yes" | "no" | "edit"
        let learnedRule = null;

        if (decision === "no") {
          item.status = "rejected";
          item.resultNote = body.note || "Rejected";
          item.decidedAt = Date.now();
          learnedRule = await learnFromFeedback(env, {
            type: item.type,
            originalText: item.body,
            decision: "no",
            note: body.note
          });
        } else {
          const orig = item.body;
          if (decision === "edit" && body.editedBody) {
            item.body = String(body.editedBody).trim();
            if (body.editedTitle) item.title = String(body.editedTitle).trim();
            learnedRule = await learnFromFeedback(env, {
              type: item.type,
              originalText: orig,
              editedText: item.body,
              decision: "edit"
            });
          }
          const res = await executeApprovedItem(env, item);
          item.status = res.ok ? "approved" : "pending";
          item.resultNote = res.note;
          item.decidedAt = Date.now();
        }

        await kvPutJson(env, "hq:queue", queue);
        return jsonResponse({ item, learnedRule });
      }

      if (url.pathname === "/api/hq/sms/send" && request.method === "POST") {
        const body = await request.json();
        const queue = await getQueue(env);
        const item = queue.find(i => i.id === body.id);
        if (!item) return jsonResponse({ error: "Item not found" }, 404);
        const smsText = `[withYou HQ #${item.id}] ${item.title}\n\n${item.body}\n\nReply YES, NO, or EDIT: <your change>`;
        const res = await sendTwilioSms(env, smsText);
        return jsonResponse(res);
      }

      if (url.pathname === "/api/hq/commercials" && request.method === "GET") {
        return jsonResponse({ commercials: await getCommercials(env) });
      }

      if (url.pathname === "/api/hq/commercials" && request.method === "POST") {
        const body = await request.json();
        const list = await getCommercials(env);
        const id = body.id || randomId("ad");
        const slug = String(body.refSlug || body.title || id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        const entry = {
          id,
          title: String(body.title || "Untitled Commercial").trim(),
          hook: String(body.hook || "").trim(),
          audience: String(body.audience || "Parents & Shift Workers").trim(),
          refSlug: slug,
          videoUrl: String(body.videoUrl || "").trim(),
          published: body.published !== false,
          createdAt: body.createdAt || Date.now()
        };
        const idx = list.findIndex(c => c.id === id);
        if (idx >= 0) list[idx] = entry;
        else list.unshift(entry);
        await kvPutJson(env, "hq:commercials", list);
        return jsonResponse({ commercial: entry });
      }

      if (url.pathname === "/api/hq/commercials" && request.method === "DELETE") {
        const id = url.searchParams.get("id");
        const list = (await getCommercials(env)).filter(c => c.id !== id);
        await kvPutJson(env, "hq:commercials", list);
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/api/hq/upload-video" && request.method === "POST") {
        if (!env.WITHYOU_MEDIA) {
          return jsonResponse({ error: "R2 bucket (WITHYOU_MEDIA) is not bound yet — paste a video URL instead, or bind WITHYOU_MEDIA in Cloudflare Pages." }, 503);
        }
        const form = await request.formData();
        const file = form.get("video");
        if (!file) return jsonResponse({ error: "Missing video file" }, 400);
        const ext = (file.name || "video.mp4").split(".").pop() || "mp4";
        const key = `commercials/${Date.now()}-${randomId("vid")}.${ext}`;
        await env.WITHYOU_MEDIA.put(key, file.stream(), {
          httpMetadata: { contentType: file.type || "video/mp4" }
        });
        return jsonResponse({ videoUrl: `${url.origin}/media/${encodeURIComponent(key)}` });
      }

      if (url.pathname === "/api/hq/members" && request.method === "GET") {
        return jsonResponse({ members: await getAllMemberEmails(env) });
      }

      if (url.pathname === "/api/hq/subscribers" && request.method === "POST") {
        const body = await request.json();
        const email = String(body.email || "").trim().toLowerCase();
        const name = String(body.name || "").trim();
        if (!email) return jsonResponse({ error: "Email required" }, 400);
        const subs = await kvGetJson(env, "hq:subscribers", []);
        if (!subs.some(s => String(s.email).toLowerCase() === email)) {
          subs.unshift({ name, email, addedAt: Date.now() });
          await kvPutJson(env, "hq:subscribers", subs);
        }
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/api/hq/draft" && request.method === "POST") {
        const body = await request.json();
        const rules = await getLearnedRules(env);
        const rulesBlock = rules.length
          ? `Founder's Learned Preferences (ALWAYS follow these):\n${rules.slice(0, 15).map(r => `- ${r.rule}`).join("\n")}`
          : "Tone: Warm, grounded, human, zero corporate hype.";
        const settings = await getSettings(env);
        const kind = body.kind || "social_post";

        let sys = `You are the marketing & operations manager for the withYou app (personalized voice navigation, storybooks, and companion). ${rulesBlock}`;
        let userPrompt = "";
        let title = "";
        let meta = body.meta || {};

        if (kind === "social_post") {
          const c = body.commercial || {};
          const link = `${settings.appUrl.replace(/\/$/, "")}/?ref=${encodeURIComponent(c.refSlug || "social")}`;
          title = `Social Post: ${c.title || "withYou Commercial"}`;
          meta = { ...meta, videoUrl: c.videoUrl || "", refLink: link };
          userPrompt = `Write a short, scroll-stopping ${body.platform || "Instagram/TikTok/Facebook"} post caption for our commercial "${c.title || "withYou"}" targeting ${c.audience || "families and shift workers"}. Hook: ${c.hook || ""}. Include this link naturally: ${link}. Max 3 hashtags.`;
        } else if (kind === "newsletter") {
          title = body.subject || "withYou Family Update";
          userPrompt = `Write a warm, concise member newsletter for withYou subscribers. Topic: ${body.topic || "new storybooks, voice navigation tips, and staying connected across different schedules"}. Keep it under 180 words, plain text, friendly sign-off from Josh.`;
        } else if (kind === "clone_reminder") {
          title = "Your withYou voice clone expires soon";
          userPrompt = `Write a gentle, helpful email reminding a user that their 72-hour trial voice clone will be deleted when their gifted minutes run out unless they pick a plan—reassure them their saved MP3 samples and free replays stay safe. Under 120 words.`;
        } else if (kind === "ad_spend") {
          const c = body.commercial || {};
          const amount = Number(body.amount || 15);
          title = `Boost "${c.title || "Commercial"}" ($${amount})`;
          meta = { ...meta, amount, commercialId: c.id };
          userPrompt = `Write a concise 2-sentence ad-buy recommendation for boosting "${c.title}" to ${c.audience || "parents & shift workers"} for $${amount}. Explain the targeting angle for social algorithms clearly.`;
        }

        const draftText = await callGemini(env, sys, userPrompt, 420);
        const queue = await getQueue(env);
        const item = {
          id: randomId("Q"),
          type: kind === "clone_reminder" ? "email" : kind,
          title,
          body: draftText,
          platform: body.platform || "",
          meta,
          status: "pending",
          createdAt: Date.now()
        };
        queue.unshift(item);
        await kvPutJson(env, "hq:queue", queue.slice(0, 80));

        if (kind === "ad_spend" && settings.autoTextAds) {
          await sendTwilioSms(env, `[withYou HQ #${item.id}] ${item.title}\n\n${item.body}\n\nReply YES, NO, or EDIT: <your change>`);
        }
        return jsonResponse({ item });
      }

      // Signal-Only AI Evaluation (only creates a card if a real signal triggers)
      if (url.pathname === "/api/hq/evaluate" && request.method === "POST") {
        const dKey = `hq:metrics:${todayKey()}`;
        const mKey = `hq:metrics:${monthKey()}`;
        const day = { ...emptyMetricBucket(), ...(await kvGetJson(env, dKey, {})) };
        const mon = { ...emptyMetricBucket(), ...(await kvGetJson(env, mKey, {})) };
        const settings = await getSettings(env);
        const commercials = await getCommercials(env);
        const dayFin = calcCostsFromBucket(day);
        const monFin = calcCostsFromBucket(mon);

        const signals = [];
        const topTab = Object.entries(mon.tabs || {}).sort((a, b) => b[1] - a[1])[0];
        if (topTab && topTab[1] >= 10) {
          signals.push(`Top guest tab this month is "${topTab[0]}" with ${topTab[1]} uses.`);
        }
        const topRef = Object.entries(mon.refs || {}).sort((a, b) => b[1] - a[1])[0];
        if (topRef && topRef[1] >= 5) {
          signals.push(`Top commercial referral link is "?ref=${topRef[0]}" (${topRef[1]} visits).`);
        }
        if (monFin.revenue > 0 && monFin.profit > settings.dailyCap) {
          signals.push(`Monthly net profit is $${monFin.profit} — healthy headroom to test a $${Math.min(15, settings.dailyCap)} ad boost.`);
        }
        if (dayFin.apiCost > 2 && dayFin.revenue === 0) {
          signals.push(`Today's API cost hit $${dayFin.apiCost} with $0 revenue — hold ad spend and focus on converting active guests.`);
        }

        if (!signals.length) {
          return jsonResponse({
            triggered: false,
            message: "No strong signal yet — staying quiet so I don't waste your time."
          });
        }

        const rules = await getLearnedRules(env);
        const rulesTxt = rules.slice(0, 10).map(r => `- ${r.rule}`).join("\n");
        const advice = await callGemini(
          env,
          `You are the signal-only growth advisor for withYou. Only give ONE concrete, high-value recommendation based strictly on the real data provided. Keep it under 60 words.\n${rulesTxt}`,
          `Signals:\n${signals.join("\n")}\nCommercials available: ${commercials.map(c => c.title).join(", ") || "None uploaded yet"}\nMonthly Profit: $${monFin.profit}, Daily Cap: $${settings.dailyCap}`,
          180
        );

        const queue = await getQueue(env);
        const item = {
          id: randomId("SIG"),
          type: "idea",
          title: "Signal-Based Recommendation",
          body: advice,
          meta: { signals },
          status: "pending",
          createdAt: Date.now()
        };
        queue.unshift(item);
        await kvPutJson(env, "hq:queue", queue.slice(0, 80));
        return jsonResponse({ triggered: true, item });
      }

      if (url.pathname === "/api/hq/settings" && request.method === "GET") {
        return jsonResponse({
          settings: await getSettings(env),
          rules: await getLearnedRules(env)
        });
      }

      if (url.pathname === "/api/hq/settings" && request.method === "POST") {
        const body = await request.json();
        const cur = await getSettings(env);
        const next = {
          appUrl: String(body.appUrl || cur.appUrl).trim(),
          dailyCap: Math.max(1, Number(body.dailyCap ?? cur.dailyCap)),
          monthlyCap: Math.max(5, Number(body.monthlyCap ?? cur.monthlyCap)),
          maxCpa: Math.max(0.5, Number(body.maxCpa ?? cur.maxCpa)),
          autoTextAds: Boolean(body.autoTextAds ?? cur.autoTextAds)
        };
        await kvPutJson(env, "hq:settings", next);
        return jsonResponse({ settings: next });
      }

      if (url.pathname === "/api/hq/rules" && request.method === "DELETE") {
        const id = url.searchParams.get("id");
        const rules = (await getLearnedRules(env)).filter(r => r.id !== id);
        await kvPutJson(env, "hq:learned_rules", rules);
        return jsonResponse({ rules });
      }

      return jsonResponse({ error: "Unknown HQ endpoint" }, 404);
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not Found", { status: 404 });
  }
};
