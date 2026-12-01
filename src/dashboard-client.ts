// Browser behavior is compiled into the package; there are no runtime asset reads.
export function compatibleIgorModelValue(
  value: string,
  provider: string,
  models: ReadonlyArray<{ id: string; provider: string }>,
): string {
  const catalogModel = models.find((model) => model.id === value);
  return catalogModel && catalogModel.provider !== provider ? "" : value;
}

export const DASHBOARD_CLIENT = `const compatibleIgorModelValue = ${compatibleIgorModelValue.toString()};
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const byId = (id) => document.getElementById(id);

// UI state that must survive the 2s re-render loop.
let lastState = null;
let verdictMap = new Map();   // candidate id -> current LLM review verdict
const expanded = new Set();   // candidate ids with the detail row open
const rejecting = new Map();  // candidate id -> draft reject reason (table rebuild pauses while typing)
const filters = { project: "", state: "", q: "" };

function toast(message, ok) {
  const t = byId("toast");
  t.textContent = message;
  t.className = ok ? "ok" : "bad";
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 4000);
}

function stat(label, value, cls) {
  const s = el("span");
  s.append(document.createTextNode(label + " "), el("b", cls || "", String(value)));
  return s;
}

// All timestamps render in the configured timezone (settings > system). Invalid zones can't reach
// here (server validates), but fall back to system anyway rather than blank the dashboard.
function fmt(iso, tz, opts) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  try { return d.toLocaleString(undefined, Object.assign({ timeZone: tz }, opts)); }
  catch { return d.toLocaleString(undefined, opts); }
}
const TIME = { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false };
const DATETIME = { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false };

function render(s) {
  lastState = s;
  document.getElementById("where").textContent = s.dataDir;
  document.getElementById("updated").textContent = "updated " + fmt(s.now, s.timezone, TIME) + " (" + s.timezone + ")";
  const p = s.pipeline;
  const failures = (p.errorCounts || []).reduce((a, c) => a + c.count, 0);
  document.getElementById("stats").replaceChildren(
    stat("promoted", p.promoted),
    stat("candidates", p.candidate),
    stat("open queue", s.candidatesTotal),
    stat("pending checkpoints", p.pendingCheckpoints),
    stat("pending events", p.unconsumedEvents, p.unconsumedEvents > s.eventBacklogWarn ? "warn" : ""),
    stat("failures", failures, failures > 0 ? "bad" : "")
  );

  const meta = document.getElementById("meta");
  const line = (k, v) => { const d = el("div"); d.append(el("b", "", k + "  "), document.createTextNode(v)); return d; };
  const prov = (r) => r.provider + " / " + r.model;
  const o = s.ollama;
  const ollamaText = o.blocked ? "BLOCKED (non-loopback host, no opt-in)"
    : !o.reachable ? "unreachable"
    : o.models.length === 0 ? "reachable, no models loaded"
    : o.models.map((m) => m.name + " (" + Math.round(m.sizeVram / 1048576) + "MiB)").join(", ");
  const rows = [
    line("extract", prov(s.providers.extract)),
    line("embed", prov(s.providers.embed)),
    line("ollama", ollamaText + ((o.missing || []).length ? "  — MODEL MISSING: " + o.missing.join(", ") : "") + (o.remoteOptIn ? "  [remote opt-in]" : ""))
  ];
  if (s.gpu) rows.push(line("gpu", s.gpu.util + "%  VRAM " + s.gpu.vramUsed + "/" + s.gpu.vramTotal + " MiB"));
  const fmtUsage = (list) => list.length
    ? list.map((b) => b.role + "@" + b.provider + " " + b.promptTokens.toLocaleString() + " in" + (b.completionTokens ? " / " + b.completionTokens.toLocaleString() + " out" : "") + " (" + b.calls + " calls)").join("   ·   ")
    : "none recorded yet";
  rows.push(line("tokens 24h", fmtUsage(s.usage.last24h)));
  rows.push(line("tokens all", fmtUsage(s.usage.total)));
  meta.replaceChildren(...rows);

  const drainBtn = document.getElementById("drain-btn");
  const drainStatus = document.getElementById("drain-status");
  drainBtn.disabled = !!s.drain.running;
  drainBtn.textContent = s.drain.running ? "Draining…" : "Run drain";
  const drainStatusText = s.drain.running
    ? "started " + fmt(s.drain.startedAt, s.timezone, TIME)
    : s.drain.lastReport
      ? (s.drain.lastExit === 0 ? "" : "FAILED: ") + s.drain.lastReport
      : "";
  drainStatus.textContent = drainStatusText;

  // The filter bar is static DOM; only its project options refresh (keeping the selection) so an
  // open dropdown or in-flight search text is never clobbered by the poll.
  const projects = [...new Set(s.candidates.map((c) => c.project).filter(Boolean))].sort();
  setFilterOptions(byId("f-project"), projects, "all projects");

  // LLM review controls: verdicts become row badges; apply routes each one through the same
  // candidate-action endpoint as a manual click.
  const rv = s.review || {};
  // Verdicts land chunk by chunk while running (server already filters them to still-open
  // candidates, including ones beyond the visible page) — badge them as they arrive.
  const served = Array.isArray(rv.verdicts) ? rv.verdicts : [];
  verdictMap = new Map(served.map((v) => [v.id, v]));
  const reviewBtn = byId("llm-review-btn");
  // The button doubles as the stop control while a review runs; verdicts landed so far are
  // applyable at any time — apply shrinks the queue and the next review picks up the rest.
  reviewBtn.disabled = !!rv.stopping;
  reviewBtn.textContent = !rv.running ? "LLM review" : rv.stopping ? "Stopping…" : "Stop review";
  const actionable = served.filter((v) => v.verdict !== "keep").length;
  const applyBtn = byId("apply-btn");
  applyBtn.hidden = actionable === 0;
  if (actionable) applyBtn.textContent = "Apply " + actionable;
  const reviewStatus = byId("review-status");
  const reviewStatusText = rv.running
    ? "asking " + (rv.model || "the model") + "…" + (served.length ? " (" + served.length + " so far)" : "") + (rv.stopping ? " — stopping after this chunk" : "")
    : served.length ? served.length + " suggestions from " + (rv.model || "") + (rv.stopped ? " — stopped early; the next review continues with the rest" : "") + (rv.error ? " — " + rv.error : "")
    : rv.error ? "review failed: " + rv.error : "";
  reviewStatus.textContent = reviewStatusText;
  const statusSeparator = byId("status-separator");
  const hideStatusSeparator = !drainStatusText && !reviewStatusText;
  if (statusSeparator.hidden !== hideStatusSeparator) statusSeparator.hidden = hideStatusSeparator;

  // A rebuild while a reject reason is being typed would eat the caret — pause the table only.
  if (rejecting.size === 0) renderCands(s);

  const logs = byId("logs");
  if (!s.logs.length) logs.replaceChildren(el("div", "line", "no activity yet"));
  else logs.replaceChildren(...s.logs.map((line) => el("div", "line" + (line.includes(" hook-err") || line.includes(" cand-err") ? " err" : ""), line)));
}

function setFilterOptions(sel, values, allLabel) {
  const sig = values.join("|");
  if (sel.dataset.sig === sig) return;
  sel.dataset.sig = sig;
  const keep = sel.value;
  sel.replaceChildren(new Option(allLabel, ""), ...values.map((v) => new Option(v, v)));
  sel.value = values.includes(keep) ? keep : "";
}

function candMatches(c) {
  if (filters.project && c.project !== filters.project) return false;
  if (filters.state && c.state !== filters.state) return false;
  if (filters.q && !(c.title + " " + c.summary + " " + c.kind).toLowerCase().includes(filters.q.toLowerCase())) return false;
  return true;
}

function detailRow(c) {
  const tr = el("tr", "detail");
  const td = el("td");
  td.colSpan = 6;
  const box = el("div", "detail");
  const dfield = (label, text, cls) => { const d = el("div", "dfield" + (cls ? " " + cls : "")); d.append(el("b", "", label), document.createTextNode(text)); return d; };
  if (c.summary && c.summary !== c.title) box.append(dfield("summary", c.summary));
  if (c.lesson) box.append(dfield("lesson", c.lesson));
  if (c.action) box.append(dfield("action", c.action));
  if (c.futureUse) box.append(dfield("future use", c.futureUse));
  const signals = [c.stability && "stability " + c.stability, c.confidence && "confidence " + c.confidence, c.specificity && "specificity " + c.specificity].filter(Boolean).join("   ·   ");
  if (signals) box.append(dfield("extractor signals", signals));
  // Evidence is a review signal even when absent/thin: 17 chars of evidence means the extractor
  // had almost nothing to go on — that alone argues for reject, and it must be visible as such.
  if (c.evidenceLength < 40) {
    box.append(dfield("evidence", (c.evidenceText || "(none recorded)") + "   — thin evidence (" + c.evidenceLength + " chars): the extractor had almost nothing to ground this", "ev thin"));
  } else {
    const evLabel = "evidence excerpt" + (c.evidenceLength > c.evidenceText.length ? " (first 600 of " + c.evidenceLength + " chars)" : "");
    box.append(dfield(evLabel, c.evidenceText, "ev"));
  }
  const sug = verdictMap.get(c.id);
  if (sug) box.append(dfield("LLM " + sug.verdict, sug.reason || "(no reason given)"));
  box.append(dfield("where", c.project + " · " + c.harness + " · " + c.id + (c.memoryId ? " → " + c.memoryId : "")));
  td.append(box);
  tr.append(td);
  return tr;
}

function actionCell(c) {
  const act = el("td", "act");
  if (rejecting.has(c.id)) {
    const input = el("input");
    input.type = "text";
    input.placeholder = "reason (optional)";
    input.value = rejecting.get(c.id) || "";
    input.addEventListener("input", () => rejecting.set(c.id, input.value));
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); confirm.click(); } });
    const confirm = el("button", "mini confirm", "Reject");
    confirm.type = "button";
    confirm.addEventListener("click", () => {
      const reason = rejecting.get(c.id) || "";
      rejecting.delete(c.id);
      sendReview(c.id, "reject", reason, confirm);
    });
    const cancel = el("button", "mini", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => { rejecting.delete(c.id); renderCands(lastState); });
    act.append(input, confirm, cancel);
    queueMicrotask(() => input.focus());
  } else {
    const promote = el("button", "mini", "Promote");
    promote.type = "button";
    promote.addEventListener("click", () => sendReview(c.id, "promote", "", promote));
    const reject = el("button", "mini danger", "Reject");
    reject.type = "button";
    reject.addEventListener("click", () => { rejecting.set(c.id, ""); renderCands(lastState); });
    act.append(promote, reject);
  }
  return act;
}

function renderCands(s) {
  if (!s) return;
  const cands = byId("cands");
  const rows = s.candidates.filter(candMatches);
  byId("cand-count").textContent = rows.length + " shown · " + s.candidatesTotal + " open";
  if (!rows.length) {
    cands.replaceChildren(el("div", "empty", s.candidates.length ? "no candidates match the filter" : "review queue is empty"));
    return;
  }
  const table = el("table");
  const head = el("tr");
  for (const h of ["extracted", "kind", "state", "project", "title", "review"]) head.append(el("th", "", h));
  table.append(head);
  for (const c of rows) {
    const tr = el("tr", "row");
    tr.append(el("td", "t", fmt(c.extractedAt, s.timezone, DATETIME)));
    const kindCell = el("td"); kindCell.append(el("span", "pill", c.kind || "?")); tr.append(kindCell);
    const stateCell = el("td"); stateCell.append(el("span", "badge " + c.state, c.state)); tr.append(stateCell);
    tr.append(el("td", "", c.project));
    const title = el("td", "title");
    const titleLine = el("div");
    titleLine.append(el("span", "chev", expanded.has(c.id) ? "▾" : "▸"), document.createTextNode(c.title));
    const sug = verdictMap.get(c.id);
    if (sug) {
      const badge = el("span", "sug " + sug.verdict, sug.verdict === "promote" ? "LLM ✓" : sug.verdict === "reject" ? "LLM ✗" : "LLM ?");
      badge.title = sug.reason;
      titleLine.append(badge);
    }
    title.append(titleLine);
    // A title alone is not reviewable — surface the summary right in the row (full text on expand).
    if (c.summary && c.summary !== c.title) title.append(el("div", "rowsum", c.summary));
    title.addEventListener("click", () => {
      if (expanded.has(c.id)) expanded.delete(c.id); else expanded.add(c.id);
      renderCands(lastState);
    });
    tr.append(title, actionCell(c));
    table.append(tr);
    if (expanded.has(c.id)) table.append(detailRow(c));
  }
  cands.replaceChildren(table);
}

async function sendReview(id, action, reason, btn) {
  btn.disabled = true;
  try {
    const res = await fetch("/api/candidate-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, action, reason })
    });
    const body = await res.json();
    if (!res.ok) toast(body.error || ("action failed (" + res.status + ")"), false);
    else toast(body.ok || (action + " done"), true);
  } catch {
    toast("action failed (network)", false);
  }
  expanded.delete(id);
  refresh();
}

for (const [id, key] of [["f-project", "project"], ["f-state", "state"]]) {
  byId(id).addEventListener("change", () => { filters[key] = byId(id).value; renderCands(lastState); });
}
byId("f-q").addEventListener("input", () => { filters.q = byId("f-q").value.trim(); renderCands(lastState); });

byId("llm-review-btn").addEventListener("click", async () => {
  const running = !!(lastState && lastState.review && lastState.review.running);
  byId("llm-review-btn").disabled = true;
  try {
    const res = await fetch("/api/llm-review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(running ? { stop: true } : {})
    });
    if (!res.ok) toast((await res.json()).error || (running ? "stop failed" : "review failed"), false);
  } catch {
    toast(running ? "stop failed (network)" : "review failed (network)", false);
  }
  refresh();
});

byId("apply-btn").addEventListener("click", async () => {
  const acts = [...verdictMap.values()].filter((v) => v.verdict === "promote" || v.verdict === "reject");
  if (!acts.length) return;
  byId("apply-btn").disabled = true;
  let ok = 0, failed = 0;
  for (const v of acts) {
    try {
      const res = await fetch("/api/candidate-action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: v.id, action: v.verdict, reason: "LLM review: " + (v.reason || "no reason given") })
      });
      if (res.ok) ok += 1; else failed += 1;
    } catch {
      failed += 1;
    }
  }
  byId("apply-btn").disabled = false;
  toast("applied " + ok + " suggestion" + (ok === 1 ? "" : "s") + (failed ? ", " + failed + " failed" : ""), failed === 0);
  refresh();
});

document.getElementById("drain-btn").addEventListener("click", async () => {
  const btn = document.getElementById("drain-btn");
  btn.disabled = true;
  try {
    await fetch("/api/drain", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  } catch {}
  refresh();
});

async function refresh() {
  try {
    const res = await fetch("/api/state");
    if (!res.ok) throw new Error(res.status);
    render(await res.json());
    document.getElementById("err").style.display = "none";
  } catch {
    document.getElementById("err").style.display = "inline";
  }
}

// ── settings panel ──
const $ = (id) => document.getElementById(id);

// Conditional fields: a control only shows when the current provider choices make it meaningful.
// "inherit" selections resolve against the effective provider from the last /api/settings payload.
let lastPayload = null;

function resolvedProviders() {
  const e = (lastPayload && lastPayload.effective) || {};
  return {
    extract: $("s-extract-provider").value || e.extractProvider || "ollama",
    embed: $("s-embed-provider").value || e.embedProvider || "ollama"
  };
}

// The model dropdowns are provider-scoped: ollama → installed tags, igor → the selected account's
// provider catalog, openai → GET /models split embed vs not. The saved value is
// kept selectable even when it's missing from the current list, so a fetch hiccup can't lose it.
function setModelOptions(sel, list, desired) {
  const mk = (v, label) => { const o = document.createElement("option"); o.value = v; o.textContent = label || v; return o; };
  const opts = [mk("", "(inherit env/default)")];
  const seen = new Set();
  for (const m of list) {
    const v = typeof m === "string" ? m : m.id;
    if (!v || seen.has(v)) continue;
    seen.add(v);
    opts.push(mk(v, typeof m === "string" ? v : (m.label && m.label !== v ? m.label + " — " + v : v)));
  }
  if (desired && !seen.has(desired)) opts.push(mk(desired, desired + " (saved)"));
  sel.replaceChildren(...opts);
  sel.value = desired || "";
}

function rebuildModels() {
  if (!lastPayload) return;
  const p = lastPayload;
  const { extract, embed } = resolvedProviders();
  let extractList;
  if (extract === "igor") {
    const account = (p.igorAccounts.data || []).find((item) => item.accountId === $("s-igor-account").value);
    extractList = account ? p.igorModels.filter((m) => m.provider === account.provider) : [];
  } else if (extract === "openai") {
    extractList = p.openaiModels.filter((id) => !/embed/i.test(id));
  } else {
    extractList = p.ollamaModels;
  }
  setModelOptions($("s-extract-model"), extractList, $("s-extract-model").dataset.value || "");
  $("h-extract-empty").hidden = extractList.length > 0;
  // Review shares the extract provider, so it picks from the same list.
  setModelOptions($("s-review-model"), extractList, $("s-review-model").dataset.value || "");
  const embedList = embed === "openai"
    ? p.openaiModels.filter((id) => /embed/i.test(id))
    : embed === "local" ? [] : p.ollamaModels;
  setModelOptions($("s-embed-model"), embedList, $("s-embed-model").dataset.value || "");
}

function rebuildIgorAccounts(desired) {
  if (!lastPayload) return;
  const view = lastPayload.igorAccounts || { state: "unavailable", data: [] };
  const state = view.state === "partial" ? "stale" : view.state;
  const active = Array.isArray(view.data) ? view.data : [];
  const select = $("s-igor-account");
  const options = [];
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = state === "loading" ? "Loading active Igor accounts…"
    : state === "empty" ? "No active Igor accounts"
    : state === "unavailable" ? "Igor accounts unavailable"
    : "Select an active Igor account";
  options.push(placeholder);
  for (const account of active) {
    const option = document.createElement("option");
    option.value = account.accountId;
    option.textContent = account.label + " — " + account.provider + " — " + account.accountId;
    options.push(option);
  }
  const selectedActive = active.some((account) => account.accountId === desired);
  if (desired && !selectedActive) {
    const stale = document.createElement("option");
    stale.value = desired;
    stale.textContent = desired + " (stale — reselect)";
    stale.dataset.stale = "true";
    options.push(stale);
  }
  select.replaceChildren(...options);
  select.value = desired || "";
  select.dataset.active = selectedActive && state === "ready" ? "true" : "false";
  select.disabled = state !== "ready" || active.length === 0;
  $("igor-account-state").textContent = selectedActive && state === "ready"
    ? "ready — selected account is active"
    : desired && !selectedActive
      ? "stale — this account is no longer active; reselect before saving or extraction"
      : state === "empty"
        ? "empty — log in through Igor, then refresh this page"
        : state === "unavailable"
          ? (view.error || "unavailable — retry after Igor is available")
          : state;
  updateIgorAccountId();
}

function updateIgorAccountId() {
  const value = $("s-igor-account").value;
  $("igor-account-id").textContent = value ? "Full ID: " + value : "";
  $("copy-igor-account").disabled = !value;
}

function updateVisibility() {
  const { extract, embed } = resolvedProviders();
  const usesOpenai = extract === "openai" || embed === "openai";
  $("f-igor-account").hidden = extract !== "igor";
  $("g-openai").hidden = !usesOpenai;
  $("f-allow").hidden = !usesOpenai && extract !== "igor";
  rebuildModels();
}

function fillSettings(p) {
  const s = p.settings, e = p.effective;
  lastPayload = p;
  $("s-extract-provider").value = s.extractProvider || "";
  $("s-embed-provider").value = s.embedProvider || "";
  $("s-extract-model").dataset.value = s.extractModel || "";
  $("s-embed-model").dataset.value = s.embedModel || "";
  $("s-review-model").dataset.value = s.reviewModel || "";
  $("h-extract-model").textContent = "effective: " + e.extractProvider + " / " + e.extractModel;
  $("h-review-model").textContent = "effective: " + e.extractProvider + " / " + e.reviewModel;
  rebuildIgorAccounts(s.igorAccountId || "");
  $("s-base").value = s.openaiBaseUrl || "";
  $("s-base").placeholder = e.openaiBaseUrl;
  $("h-key").textContent = p.hasApiKey ? "API key: set (env)" : "API key: not set — SELF_IMPROVE_OPENAI_API_KEY env only, never stored here";
  $("s-allow").checked = !!s.allowRemoteLlm;
  updateVisibility();
}

// A user's in-flight model pick survives provider-driven rebuilds via dataset.value.
$("s-extract-model").addEventListener("change", () => { $("s-extract-model").dataset.value = $("s-extract-model").value; });
$("s-embed-model").addEventListener("change", () => { $("s-embed-model").dataset.value = $("s-embed-model").value; });
$("s-review-model").addEventListener("change", () => { $("s-review-model").dataset.value = $("s-review-model").value; });
$("s-extract-provider").addEventListener("change", updateVisibility);
$("s-embed-provider").addEventListener("change", updateVisibility);
$("s-igor-account").addEventListener("change", () => {
  const account = (lastPayload.igorAccounts.data || [])
    .find((item) => item.accountId === $("s-igor-account").value);
  $("s-igor-account").dataset.active = (lastPayload.igorAccounts.data || [])
    .some((account) => account.accountId === $("s-igor-account").value) ? "true" : "false";
  if (account && resolvedProviders().extract === "igor") {
    for (const id of ["s-extract-model", "s-review-model"]) {
      $(id).dataset.value = compatibleIgorModelValue(
        $(id).dataset.value || "",
        account.provider,
        lastPayload.igorModels,
      );
    }
  }
  updateIgorAccountId();
  rebuildModels();
});
$("copy-igor-account").addEventListener("click", async () => {
  const accountId = $("s-igor-account").value;
  if (!accountId) return;
  try {
    await navigator.clipboard.writeText(accountId);
    $("igor-account-state").textContent = "ready — full account ID copied";
  } catch {
    $("igor-account-state").textContent = "copy failed — select the full ID shown above";
  }
});
$("refresh-igor-accounts").addEventListener("click", () => loadSettings());

async function loadSettings() {
  $("igor-account-state").textContent = "loading";
  try {
    fillSettings(await (await fetch("/api/settings")).json());
  } catch {
    $("save-msg").textContent = "failed to load settings";
    $("save-msg").className = "bad";
  }
}

// Auto-save: every control commit (select change, checkbox toggle, text blur/Enter) persists the
// whole overlay — no Save button. In-flight coalescing: a save landing while another runs re-runs
// once at the end so the last UI state always wins.
let saving = false;
let saveQueued = false;
async function saveSettings() {
  if (saving) { saveQueued = true; return; }
  if (resolvedProviders().extract === "igor" && $("s-igor-account").dataset.active !== "true") {
    $("save-msg").textContent = "select a currently active Igor account before saving";
    $("save-msg").className = "bad";
    return;
  }
  saving = true;
  const doc = {};
  if ($("s-extract-provider").value) doc.extractProvider = $("s-extract-provider").value;
  if ($("s-embed-provider").value) doc.embedProvider = $("s-embed-provider").value;
  if ($("s-extract-model").value.trim()) doc.extractModel = $("s-extract-model").value.trim();
  if ($("s-embed-model").value.trim()) doc.embedModel = $("s-embed-model").value.trim();
  if ($("s-review-model").value.trim()) doc.reviewModel = $("s-review-model").value.trim();
  if ($("s-igor-account").value) doc.igorAccountId = $("s-igor-account").value;
  if ($("s-base").value.trim()) doc.openaiBaseUrl = $("s-base").value.trim();
  if ($("s-allow").checked) doc.allowRemoteLlm = true;
  const msg = $("save-msg");
  try {
    const res = await fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(doc) });
    const body = await res.json();
    if (!res.ok) { msg.textContent = body.error || ("save failed (" + res.status + ")"); msg.className = "bad"; return; }
    fillSettings(body);
    msg.textContent = "saved";
    msg.className = "ok";
    refresh();
  } catch {
    msg.textContent = "save failed (network)";
    msg.className = "bad";
  } finally {
    saving = false;
    if (saveQueued) { saveQueued = false; saveSettings(); }
  }
}

// Element-level listeners (dataset.value bookkeeping, visibility) run first; this bubbling form
// listener then persists the committed state.
$("settings-form").addEventListener("change", () => saveSettings());
$("settings-form").addEventListener("submit", (ev) => { ev.preventDefault(); saveSettings(); });

// ── color theme ──
// Match the AR/Igor shell: an explicit choice wins over the system preference and is restored before
// first paint by the small head script above.
function setTheme(theme, persist) {
  document.documentElement.dataset.theme = theme;
  if (persist) {
    try { localStorage.setItem("mm-dashboard-theme", theme); } catch {}
  }
  for (const name of ["light", "dark"]) {
    const button = byId("theme-" + name);
    const active = name === theme;
    button.classList.toggle("on", active);
    button.setAttribute("aria-pressed", String(active));
  }
}
byId("theme-light").addEventListener("click", () => setTheme("light", true));
byId("theme-dark").addEventListener("click", () => setTheme("dark", true));
setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light", false);

// ── page tabs ──
// The shell (header/actions/tabs) never scrolls away; only <main> scrolls. The active page rides the
// URL hash so a reload lands back on the same page.
const PAGE_NAMES = ["review", "activity", "settings"];
function showPage(name) {
  if (!PAGE_NAMES.includes(name)) name = "review";
  for (const p of PAGE_NAMES) byId("page-" + p).hidden = p !== name;
  document.querySelectorAll(".tabbar button").forEach((b) => {
    const active = b.dataset.page === name;
    b.classList.toggle("on", active);
    b.setAttribute("aria-current", active ? "page" : "false");
  });
  if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
}
document.querySelectorAll(".tabbar button").forEach((b) => b.addEventListener("click", () => showPage(b.dataset.page)));
window.addEventListener("hashchange", () => showPage(location.hash.slice(1)));
showPage(location.hash.slice(1));

refresh();
loadSettings();
setInterval(refresh, 2000);`;
