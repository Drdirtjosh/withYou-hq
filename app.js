
const TOKEN_KEY = "withyou_hq_token_v1";
let hqToken = localStorage.getItem(TOKEN_KEY) || "";
let currentQueue = [];
let editingItemId = null;

function esc(s) {
  return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 2800);
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (hqToken) headers.Authorization = `Bearer ${hqToken}`;
  if (opts.body && !(opts.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401) {
    logout();
    throw new Error("Session expired — please sign in again.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function showApp() {
  document.getElementById("loginScreen").classList.add("hidden");
  document.getElementById("hqShell").classList.remove("hidden");
  loadInbox();
  loadMetrics();
  loadCommercials();
  loadMembers();
  loadBrain();
}

function logout() {
  hqToken = "";
  localStorage.removeItem(TOKEN_KEY);
  document.getElementById("hqShell").classList.add("hidden");
  document.getElementById("loginScreen").classList.remove("hidden");
}

/* ==================== 1. INBOX ==================== */
async function loadInbox() {
  try {
    const data = await api("/api/hq/queue");
    currentQueue = data.items || [];
    const pendingCount = currentQueue.filter(i => i.status === "pending").length;
    const badge = document.getElementById("inboxBadge");
    badge.textContent = String(pendingCount);
    badge.classList.toggle("hidden", pendingCount === 0);

    const list = document.getElementById("queueList");
    if (!currentQueue.length) {
      list.innerHTML = `<div class="card muted">All caught up! Nothing waiting for approval right now.</div>`;
      return;
    }

    list.innerHTML = currentQueue.map(item => `
      <div class="q-card ${item.status === "pending" ? "pending" : ""}">
        <div class="q-top">
          <span class="q-tag">${esc(item.type)} • ${esc(item.status)}</span>
          <span class="muted">#${esc(item.id)}</span>
        </div>
        <h3>${esc(item.title)}</h3>
        <div class="q-body">${esc(item.body)}</div>
        ${item.status === "pending" ? `
          <div class="q-actions">
            <button class="btn btn-green btn-sm" data-decide="yes" data-id="${esc(item.id)}">✅ Yes</button>
            <button class="btn btn-outline btn-sm" data-decide="edit" data-id="${esc(item.id)}">✏️ Edit</button>
            <button class="btn btn-red btn-sm" data-decide="no" data-id="${esc(item.id)}">❌ No</button>
          </div>
          <button class="btn btn-outline btn-sm full-width" style="margin-top:6px;" data-sms-id="${esc(item.id)}">📱 Text Me This for SMS Yes/No</button>
        ` : `<div class="q-note">${esc(item.resultNote || "Completed")}</div>`}
      </div>
    `).join("");
  } catch (e) {
    toast(e.message);
  }
}

/* ==================== 2. PROFIT & USAGE ==================== */
async function loadMetrics() {
  try {
    const m = await api("/api/hq/metrics");
    const tf = m.today.finance;
    const mf = m.month.finance;
    document.getElementById("kpiTodayProfit").textContent = `$${tf.profit.toFixed(2)}`;
    document.getElementById("kpiTodayBreak").textContent = `Rev $${tf.revenue.toFixed(2)} • API $${tf.apiCost.toFixed(2)} • Ads $${tf.adSpend.toFixed(2)}`;
    document.getElementById("kpiMonthProfit").textContent = `$${mf.profit.toFixed(2)}`;
    document.getElementById("kpiMonthBreak").textContent = `Rev $${mf.revenue.toFixed(2)} • API $${mf.apiCost.toFixed(2)} • Ads $${mf.adSpend.toFixed(2)}`;

    document.getElementById("apiBreakdown").innerHTML = `
      <div class="metric-row"><span>ElevenLabs Voice (${Number(m.month.elevenLabsChars || 0).toLocaleString()} chars)</span><strong>$${mf.elevenCost.toFixed(2)}</strong></div>
      <div class="metric-row"><span>Gemini AI (${Number(m.month.geminiCalls || 0).toLocaleString()} calls)</span><strong>$${mf.geminiCost.toFixed(2)}</strong></div>
      <div class="metric-row"><span>HERE Maps &amp; Routing (${Number(m.month.hereCalls || 0).toLocaleString()} calls)</span><strong>$${mf.hereCost.toFixed(2)}</strong></div>
      <div class="metric-row"><span>Ad Spend</span><strong>$${mf.adSpend.toFixed(2)}</strong></div>
    `;

    const tabs = m.month.tabs || {};
    document.getElementById("guestTabsList").innerHTML = Object.entries(tabs)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `<div class="metric-row"><span>${esc(k.toUpperCase())}</span><strong>${v} visits</strong></div>`)
      .join("") || `<div class="muted">No guest telemetry yet.</div>`;

    const refs = m.month.refs || {};
    const refEntries = Object.entries(refs).sort((a, b) => b[1] - a[1]);
    document.getElementById("refLeaderboard").innerHTML = refEntries.length
      ? refEntries.map(([k, v]) => `<div class="metric-row"><span>?ref=${esc(k)}</span><strong>${v} clicks</strong></div>`).join("")
      : `<div class="muted">No commercial referral clicks yet.</div>`;
  } catch (e) {
    toast(e.message);
  }
}

/* ==================== 3. COMMERCIALS ==================== */
async function loadCommercials() {
  try {
    const data = await api("/api/hq/commercials");
    const list = data.commercials || [];
    const el = document.getElementById("commercialsList");
    if (!list.length) {
      el.innerHTML = `<div class="card muted">Upload your 4 commercials above to auto-publish them to /watch and draft social posts.</div>`;
      return;
    }
    el.innerHTML = list.map(c => `
      <div class="card">
        <div class="q-top">
          <strong>${esc(c.title)}</strong>
          <span class="pill">${c.published ? "Live on /watch" : "Draft"}</span>
        </div>
        <div class="muted small-mb">Audience: ${esc(c.audience)} • Tracking: <code>?ref=${esc(c.refSlug)}</code></div>
        ${c.videoUrl ? `<video controls playsinline preload="metadata" src="${esc(c.videoUrl)}" style="width:100%;border-radius:10px;max-height:220px;background:#000;margin-bottom:8px;"></video>` : ""}
        <div class="row-gap">
          <button class="btn btn-green btn-sm flex-1" data-draft-social="${esc(c.id)}">✨ Draft Social Post</button>
          <button class="btn btn-dark btn-sm flex-1" data-draft-ad="${esc(c.id)}">📈 Pitch Ad Boost</button>
          <button class="btn btn-red btn-sm" data-del-comm="${esc(c.id)}">×</button>
        </div>
      </div>
    `).join("");
    window.__commercials = list;
  } catch (e) {
    toast(e.message);
  }
}

/* ==================== 4. EMAILS ==================== */
async function loadMembers() {
  try {
    const data = await api("/api/hq/members");
    const list = data.members || [];
    document.getElementById("memberCountPill").textContent = `${list.length} contacts`;
    document.getElementById("membersList").innerHTML = list.length
      ? list.map(m => `
          <div class="metric-row">
            <div><strong>${esc(m.name)}</strong><div class="muted">${esc(m.email)}</div></div>
            <span class="pill">${esc(m.plan)} • ${m.credits} cr</span>
          </div>
        `).join("")
      : `<div class="muted">No members or subscribers yet.</div>`;
  } catch (e) {
    toast(e.message);
  }
}

/* ==================== 5. BRAIN & SETTINGS ==================== */
async function loadBrain() {
  try {
    const [status, cfg] = await Promise.all([api("/api/hq/status"), api("/api/hq/settings")]);
    const labels = [
      ["kv", "Shared KV Database"],
      ["gemini", "Gemini AI Brain"],
      ["twilio", "Twilio SMS Yes/No"],
      ["resend", "Resend Email"],
      ["meta", "Social Auto-Post"],
      ["r2", "R2 Video Storage"]
    ];
    document.getElementById("statusBadges").innerHTML = labels.map(([k, lbl]) =>
      `<span class="conn-badge ${status[k] ? "ok" : "off"}">${status[k] ? "✅" : "⚪"} ${lbl}</span>`
    ).join("");

    const s = cfg.settings || {};
    document.getElementById("setAppUrl").value = s.appUrl || "";
    document.getElementById("setDailyCap").value = s.dailyCap ?? 20;
    document.getElementById("setMonthlyCap").value = s.monthlyCap ?? 200;
    document.getElementById("setAutoTextAds").checked = Boolean(s.autoTextAds);

    const rules = cfg.rules || [];
    document.getElementById("rulesList").innerHTML = rules.length
      ? rules.map(r => `
          <div class="metric-row">
            <span>${esc(r.rule)}</span>
            <button class="btn btn-red btn-sm" data-del-rule="${esc(r.id)}">×</button>
          </div>
        `).join("")
      : `<div class="muted">No learned rules yet — edit or reject any draft in your Inbox and HQ will remember your style.</div>`;
  } catch (e) {
    toast(e.message);
  }
}

/* ==================== EVENTS ==================== */
document.addEventListener("DOMContentLoaded", () => {
  if (hqToken) showApp();

  document.getElementById("loginForm").addEventListener("submit", async e => {
    e.preventDefault();
    const pw = document.getElementById("loginPassword").value;
    const errEl = document.getElementById("loginErr");
    errEl.classList.add("hidden");
    try {
      const res = await fetch("/api/hq/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pw })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Login failed");
      hqToken = data.token;
      localStorage.setItem(TOKEN_KEY, hqToken);
      document.getElementById("loginPassword").value = "";
      showApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  });

  document.getElementById("logoutBtn").addEventListener("click", logout);

  document.querySelectorAll(".tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".view").forEach(v => v.classList.toggle("active", v.id === `tab-${tab}`));
    });
  });

  // Inbox Yes / No / Edit
  document.getElementById("queueList").addEventListener("click", async e => {
    const smsBtn = e.target.closest("[data-sms-id]");
    if (smsBtn) {
      try {
        const res = await api("/api/hq/sms/send", { method: "POST", body: JSON.stringify({ id: smsBtn.dataset.smsId }) });
        toast(res.sent ? "Texted your phone! Reply YES, NO, or EDIT:" : res.reason);
      } catch (err) { toast(err.message); }
      return;
    }

    const btn = e.target.closest("[data-decide]");
    if (!btn) return;
    const id = btn.dataset.id;
    const decision = btn.dataset.decide;
    const item = currentQueue.find(i => i.id === id);
    if (!item) return;

    if (decision === "edit") {
      editingItemId = id;
      document.getElementById("editTitleInput").value = item.title;
      document.getElementById("editBodyInput").value = item.body;
      document.getElementById("editModal").classList.remove("hidden");
      return;
    }

    try {
      const res = await api("/api/hq/queue/decide", {
        method: "POST",
        body: JSON.stringify({ id, decision })
      });
      toast(res.learnedRule ? `Done! Learned: ${res.learnedRule}` : (res.item?.resultNote || "Updated!"));
      loadInbox();
      loadMetrics();
      loadBrain();
    } catch (err) { toast(err.message); }
  });

  document.getElementById("closeEditModal").addEventListener("click", () => {
    document.getElementById("editModal").classList.add("hidden");
  });

  document.getElementById("confirmEditBtn").addEventListener("click", async () => {
    if (!editingItemId) return;
    try {
      const res = await api("/api/hq/queue/decide", {
        method: "POST",
        body: JSON.stringify({
          id: editingItemId,
          decision: "edit",
          editedTitle: document.getElementById("editTitleInput").value,
          editedBody: document.getElementById("editBodyInput").value
        })
      });
      document.getElementById("editModal").classList.add("hidden");
      toast(res.learnedRule ? `Approved! Learned: ${res.learnedRule}` : "Approved!");
      loadInbox();
      loadBrain();
    } catch (err) { toast(err.message); }
  });

  document.getElementById("runSignalCheckBtn").addEventListener("click", async () => {
    try {
      const res = await api("/api/hq/evaluate", { method: "POST" });
      toast(res.triggered ? "New signal-based recommendation added!" : res.message);
      if (res.triggered) loadInbox();
    } catch (err) { toast(err.message); }
  });

  // Profit
  document.getElementById("refreshMetricsBtn").addEventListener("click", loadMetrics);
  document.getElementById("logFinanceBtn").addEventListener("click", async () => {
    const rev = Number(document.getElementById("logRevInput").value || 0);
    const ad = Number(document.getElementById("logAdInput").value || 0);
    if (!rev && !ad) return;
    await api("/api/hq/log-finance", { method: "POST", body: JSON.stringify({ revenue: rev, adSpend: ad }) });
    document.getElementById("logRevInput").value = "";
    document.getElementById("logAdInput").value = "";
    loadMetrics();
    toast("Logged to P&L!");
  });

  // Commercials
  document.getElementById("saveCommBtn").addEventListener("click", async () => {
    const title = document.getElementById("commTitle").value.trim();
    if (!title) { toast("Enter a title first."); return; }
    let videoUrl = document.getElementById("commUrl").value.trim();
    const file = document.getElementById("commFile").files?.[0];
    if (file) {
      toast("Uploading video...");
      const fd = new FormData();
      fd.append("video", file);
      try {
        const up = await api("/api/hq/upload-video", { method: "POST", body: fd });
        videoUrl = up.videoUrl;
      } catch (err) {
        toast(err.message);
        return;
      }
    }
    await api("/api/hq/commercials", {
      method: "POST",
      body: JSON.stringify({
        title,
        hook: document.getElementById("commHook").value.trim(),
        audience: document.getElementById("commAudience").value.trim(),
        refSlug: document.getElementById("commRef").value.trim(),
        videoUrl,
        published: document.getElementById("commPublished").checked
      })
    });
    document.getElementById("commTitle").value = "";
    document.getElementById("commHook").value = "";
    document.getElementById("commUrl").value = "";
    document.getElementById("commFile").value = "";
    loadCommercials();
    toast("Commercial saved & live on /watch!");
  });

  document.getElementById("commercialsList").addEventListener("click", async e => {
    const socialBtn = e.target.closest("[data-draft-social]");
    const adBtn = e.target.closest("[data-draft-ad]");
    const delBtn = e.target.closest("[data-del-comm]");
    const list = window.__commercials || [];

    if (socialBtn) {
      const c = list.find(x => x.id === socialBtn.dataset.draftSocial);
      toast("Drafting social post...");
      await api("/api/hq/draft", { method: "POST", body: JSON.stringify({ kind: "social_post", commercial: c }) });
      loadInbox();
      toast("Draft added to Inbox for Yes/No/Edit!");
    } else if (adBtn) {
      const c = list.find(x => x.id === adBtn.dataset.draftAd);
      toast("Drafting ad pitch...");
      await api("/api/hq/draft", { method: "POST", body: JSON.stringify({ kind: "ad_spend", commercial: c, amount: 15 }) });
      loadInbox();
      toast("Ad spend proposal added to Inbox (+ SMS if enabled)!");
    } else if (delBtn) {
      await api(`/api/hq/commercials?id=${encodeURIComponent(delBtn.dataset.delComm)}`, { method: "DELETE" });
      loadCommercials();
      toast("Removed commercial");
    }
  });

  // Emails
  document.getElementById("draftNewsletterBtn").addEventListener("click", async () => {
    toast("Drafting newsletter...");
    await api("/api/hq/draft", {
      method: "POST",
      body: JSON.stringify({
        kind: "newsletter",
        subject: document.getElementById("nlSubject").value.trim(),
        topic: document.getElementById("nlTopic").value.trim()
      })
    });
    loadInbox();
    toast("Newsletter draft added to Inbox!");
  });

  document.getElementById("draftCloneRemBtn").addEventListener("click", async () => {
    toast("Drafting 72h reminder...");
    await api("/api/hq/draft", { method: "POST", body: JSON.stringify({ kind: "clone_reminder" }) });
    loadInbox();
    toast("72h reminder added to Inbox!");
  });

  document.getElementById("addSubBtn").addEventListener("click", async () => {
    const email = document.getElementById("subEmail").value.trim();
    if (!email) return;
    await api("/api/hq/subscribers", {
      method: "POST",
      body: JSON.stringify({ name: document.getElementById("subName").value.trim(), email })
    });
    document.getElementById("subName").value = "";
    document.getElementById("subEmail").value = "";
    loadMembers();
    toast("Subscriber saved!");
  });

  // Brain & Settings
  document.getElementById("saveSettingsBtn").addEventListener("click", async () => {
    await api("/api/hq/settings", {
      method: "POST",
      body: JSON.stringify({
        appUrl: document.getElementById("setAppUrl").value.trim(),
        dailyCap: Number(document.getElementById("setDailyCap").value || 20),
        monthlyCap: Number(document.getElementById("setMonthlyCap").value || 200),
        autoTextAds: document.getElementById("setAutoTextAds").checked
      })
    });
    toast("Guardrails saved!");
  });

  document.getElementById("rulesList").addEventListener("click", async e => {
    const del = e.target.closest("[data-del-rule]");
    if (!del) return;
    await api(`/api/hq/rules?id=${encodeURIComponent(del.dataset.delRule)}`, { method: "DELETE" });
    loadBrain();
    toast("Rule removed");
  });
});
