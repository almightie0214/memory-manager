import { DASHBOARD_CLIENT } from "./dashboard-client.js";

// Store- and provider-derived values are assigned by the client through textContent/createTextNode.
export const DASHBOARD_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MM dashboard</title>
<script>
  let initialTheme = "";
  try { initialTheme = localStorage.getItem("mm-dashboard-theme") || ""; } catch {}
  if (initialTheme !== "dark" && initialTheme !== "light") {
    try {
      initialTheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    } catch {
      initialTheme = "light";
    }
  }
  document.documentElement.dataset.theme = initialTheme;
</script>
<style>
  :root {
    color-scheme: light dark;
    --bg:#f4f6f9; --panel:#ffffff; --panel2:#f8fafc; --line:#e3e8ee; --ink:#182230; --ink2:#556070; --ink3:#8f98a5;
    --accent:#3b5bdb; --accent-hover:#3350c4; --accent-ink:#ffffff;
    --ok:#177245; --warn:#96660a; --bad:#b42318;
    --ok-bg:#e8f5ee; --warn-bg:#fdf3d8; --bad-bg:#fdebe9; --chip:#eef1f5;
    --shadow:0 1px 2px rgba(16,24,40,.05);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg:#0f141c; --panel:#161c26; --panel2:#1b2230; --line:#28303e; --ink:#e6eaf1; --ink2:#a0aab8; --ink3:#6b7583;
      --accent:#7c93ff; --accent-hover:#93a6ff; --accent-ink:#0f141c;
      --ok:#4cc38a; --warn:#d4a72c; --bad:#f2726a;
      --ok-bg:rgba(76,195,138,.12); --warn-bg:rgba(212,167,44,.14); --bad-bg:rgba(242,114,106,.12); --chip:#232b39;
      --shadow:none;
    }
  }
  * { box-sizing: border-box; }
  /* App shell: header + stats + tabs stay fixed; only <main> scrolls, so drain/review/tabs are
     reachable from any scroll depth on any page. */
  body { margin:0 auto; max-width:1180px; height:100vh; overflow:hidden; display:flex; flex-direction:column; background:var(--bg); color:var(--ink); font:14px/1.5 ui-sans-serif,system-ui,sans-serif; padding:18px 20px 0; }
  main { flex:1; overflow-y:auto; padding:14px 2px 24px; }
  h1 { font-size:16px; margin:0; font-weight:700; letter-spacing:-.01em; }
  .sub { color:var(--ink2); font-size:12px; }
  .mono { font-family:ui-monospace,Consolas,monospace; font-size:11px; color:var(--ink3); }
  header { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; gap:12px; flex-wrap:wrap; }
  .stats { display:flex; gap:16px; flex-wrap:wrap; align-items:center; padding:8px 2px; border-top:1px solid var(--line); font-size:12px; color:var(--ink2); }
  .stats b { color:var(--ink); font-weight:650; font-variant-numeric:tabular-nums; }
  .stats b.warn { color:var(--warn); } .stats b.bad { color:var(--bad); }
  .tabbar { display:flex; gap:2px; border-bottom:1px solid var(--line); }
  .tabbar button { background:transparent; border:none; border-bottom:2px solid transparent; border-radius:0; color:var(--ink2); padding:7px 12px; font-weight:600; cursor:pointer; }
  .tabbar button:hover { background:transparent; border-color:transparent; border-bottom-color:var(--line); color:var(--ink); }
  .tabbar button.on, .tabbar button.on:hover { color:var(--ink); border-bottom-color:var(--accent); }
  .page[hidden] { display:none; }
  .actionrow { display:flex; align-items:center; gap:8px; flex-wrap:wrap; justify-content:flex-end; }
  .statusline { font-size:12px; color:var(--ink2); text-align:right; max-width:640px; }
  .meta { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:10px 14px; margin-bottom:12px; font-size:13px; color:var(--ink2); display:grid; gap:4px; box-shadow:var(--shadow); }
  .meta b { color:var(--ink); font-weight:600; }
  .sechead { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin:20px 0 8px; }
  .sechead h2 { font-size:12px; color:var(--ink2); font-weight:700; text-transform:uppercase; letter-spacing:.06em; margin:0; }
  .filters { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .filters select, .filters input { background:var(--panel); border:1px solid var(--line); border-radius:6px; color:var(--ink); padding:0 8px; height:28px; font:12px inherit; }
  .filters input { width:180px; }
  table { width:100%; border-collapse:collapse; background:var(--panel); border:1px solid var(--line); border-radius:10px; overflow:hidden; font-size:13px; box-shadow:var(--shadow); }
  th, td { text-align:left; padding:7px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--ink3); font-weight:600; font-size:11px; text-transform:uppercase; letter-spacing:.04em; background:var(--panel2); }
  tr:last-child td { border-bottom:none; }
  tr.row:hover td { background:var(--panel2); }
  td.t { white-space:nowrap; color:var(--ink2); font-variant-numeric:tabular-nums; }
  td.title { cursor:pointer; }
  td.title .chev { display:inline-block; width:14px; color:var(--ink3); font-size:10px; }
  td.title .rowsum { color:var(--ink3); font-size:12px; padding-left:14px; max-width:560px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .pill { display:inline-block; padding:1px 8px; border-radius:999px; background:var(--chip); font-size:11px; color:var(--ink2); }
  .badge { display:inline-block; padding:1px 8px; border-radius:999px; font-size:11px; font-weight:600; }
  .badge.candidate { background:var(--warn-bg); color:var(--warn); }
  .badge.validated { background:var(--ok-bg); color:var(--ok); }
  .sug { display:inline-block; margin-left:6px; padding:0 7px; border-radius:999px; font-size:11px; font-weight:600; cursor:default; }
  .sug.promote { background:var(--ok-bg); color:var(--ok); }
  .sug.reject { background:var(--bad-bg); color:var(--bad); }
  .sug.keep { background:var(--chip); color:var(--ink3); }
  tr.detail td { background:var(--panel2); padding:10px 14px 12px 38px; }
  .detail .dfield { margin-bottom:6px; font-size:13px; }
  .detail .dfield b { display:block; font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:.04em; color:var(--ink3); margin-bottom:1px; }
  .detail .dfield.ev { font:12px/1.6 ui-monospace,Consolas,monospace; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--ink2); background:var(--panel); border:1px solid var(--line); border-radius:6px; padding:6px 8px; }
  .detail .dfield.ev b { font-family:ui-sans-serif,system-ui,sans-serif; }
  .detail .dfield.ev.thin { border-color:var(--warn); color:var(--warn); }
  .logs { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:10px 12px; font:12px/1.7 ui-monospace,Consolas,monospace; overflow-x:auto; color:var(--ink2); box-shadow:var(--shadow); }
  .logs .line { white-space:pre; }
  .logs .line.err { color:var(--bad); }
  .empty { color:var(--ink3); padding:12px 14px; background:var(--panel); border:1px solid var(--line); border-radius:10px; }
  #err { color:var(--bad); font-size:12px; display:none; }
  [hidden] { display:none !important; }
  /* One column of stacked groups, capped width — fields align on a fixed 3-col grid instead of
     wrapping raggedly across the full viewport. */
  .form { padding:2px 0 16px; display:grid; gap:6px; max-width:960px; }
  .group { display:grid; grid-template-columns:repeat(auto-fill,minmax(240px,1fr)); gap:10px 18px; align-items:start; border-top:1px solid var(--line); padding:10px 0 12px; }
  .group h3 { grid-column:1/-1; margin:0; font-size:11px; font-weight:650; text-transform:uppercase; letter-spacing:.05em; color:var(--ink3); }
  .field { display:grid; gap:4px; font-size:12px; color:var(--ink2); align-content:start; }
  .field input[type=text], .field select { background:var(--panel); border:1px solid var(--line); border-radius:6px; color:var(--ink); padding:0 8px; height:31px; font:13px inherit; width:100%; }
  .field .hint { color:var(--ink3); font-size:11px; }
  .actions { display:flex; align-items:center; gap:12px; flex-wrap:wrap; border-top:1px solid var(--line); padding-top:12px; }
  .actions .hint { color:var(--ink3); font-size:11px; }
  button { background:var(--accent); border:1px solid var(--accent); color:var(--accent-ink); border-radius:6px; padding:6px 18px; font:13px inherit; font-weight:600; cursor:pointer; }
  button:hover { background:var(--accent-hover); border-color:var(--accent-hover); }
  #save-msg { font-size:12px; color:var(--ink2); }
  #save-msg.bad { color:var(--bad); } #save-msg.ok { color:var(--ok); }
  .hint.bad { color:var(--bad); }
  .headerside { display:flex; flex-direction:column; align-items:flex-end; gap:4px; }
  button:disabled { opacity:.55; cursor:default; }
  button.mini { padding:2px 10px; font-size:12px; font-weight:500; background:var(--panel); color:var(--ink); border-color:var(--line); }
  button.mini:hover { background:var(--chip); border-color:var(--line); }
  button.mini.danger { color:var(--bad); }
  button.mini.confirm { background:var(--bad); border-color:var(--bad); color:#fff; }
  td.act { white-space:nowrap; text-align:right; }
  td.act button + button, td.act input + button { margin-left:6px; }
  td.act input { background:var(--panel); border:1px solid var(--line); border-radius:6px; color:var(--ink); padding:0 8px; height:24px; font:12px inherit; width:160px; }
  .checkline { display:flex; gap:8px; align-items:flex-start; font-size:12px; color:var(--ink2); border-top:1px solid var(--line); padding:10px 0 12px; }
  .warnnote { color:var(--warn); }
  #toast { position:fixed; right:20px; bottom:20px; max-width:420px; padding:10px 14px; border-radius:8px; font-size:13px; box-shadow:0 4px 16px rgba(0,0,0,.18); border:1px solid var(--line); background:var(--panel); }
  #toast.ok { border-color:var(--ok); color:var(--ok); }
  #toast.bad { border-color:var(--bad); color:var(--bad); }
</style>
<style id="auto-relay-theme">
  :root {
    color-scheme: light;
    --ar-bg:#ffffff; --ar-sidebar:#f4f3ff; --ar-topbar:#fff7fa;
    --ar-card:#e9f3ff; --ar-line:#c9d8f2;
    --ar-text:#10172a; --ar-muted:#53617c; --ar-dim:#7e8aa0;
    --ar-accent:#5364f5; --ar-accent-soft:#dbe4ff;
    --ar-success:#2eaa78; --ar-warning:#c59500; --ar-danger:#cf4e58;
    --page-gutter:clamp(22px,3vw,42px);
    --shell-header-height:65px; --shell-sidebar-width:188px;
    --mobile-header-height:94px; --mobile-tabs-height:48px;
    --mobile-shell-height:calc(var(--mobile-header-height) + var(--mobile-tabs-height));
    --bg:var(--ar-bg); --panel:var(--ar-bg); --panel2:var(--ar-sidebar);
    --line:var(--ar-line); --ink:var(--ar-text); --ink2:var(--ar-muted); --ink3:var(--ar-dim);
    --accent:var(--ar-accent); --accent-hover:#4354e8; --accent-ink:#ffffff;
    --ok:var(--ar-success); --warn:var(--ar-warning); --bad:var(--ar-danger);
    --ok-bg:#ddf4e9; --warn-bg:#fff3ca; --bad-bg:#fde4e6; --chip:var(--ar-card);
    --shadow:none;
  }
  html[data-theme="dark"] {
    color-scheme:dark;
    --ar-bg:#141625; --ar-sidebar:#1b1c31; --ar-topbar:#211b2a;
    --ar-card:#202c42; --ar-line:#3b4967;
    --ar-text:#f5f6ff; --ar-muted:#b1bad0; --ar-dim:#818da8;
    --ar-accent:#8a96ff; --ar-accent-soft:#303b71;
    --ar-success:#59c99b; --ar-warning:#e1b84d; --ar-danger:#ef737c;
    --accent-hover:#9ca6ff; --accent-ink:#111426;
    --ok-bg:rgba(89,201,155,.14); --warn-bg:rgba(225,184,77,.15);
    --bad-bg:rgba(239,115,124,.14);
  }
  html, body { background:var(--ar-bg); }
  body {
    max-width:none; height:100vh; height:100dvh; margin:0;
    padding:var(--shell-header-height) 0 0; display:block;
    color:var(--ar-text); background:var(--ar-bg);
    font:15px/1.5 "Segoe UI",system-ui,-apple-system,BlinkMacSystemFont,sans-serif;
  }
  header {
    position:fixed; inset:0 0 auto; z-index:10;
    height:var(--shell-header-height); min-height:var(--shell-header-height);
    margin:0; padding:8px 16px;
    flex-wrap:nowrap; gap:18px; background:var(--ar-topbar); border-bottom:1px solid var(--ar-line);
  }
  .brand {
    width:var(--shell-sidebar-width); min-width:var(--shell-sidebar-width);
    display:flex; align-items:center; gap:10px;
  }
  .brand-mark {
    width:34px; height:34px; flex:0 0 auto; display:grid; place-items:center;
    border-radius:9px; color:#fff; background:var(--ar-accent);
    font-size:12px; font-weight:700;
  }
  .brand-copy { min-width:0; line-height:1.15; }
  h1 { color:var(--ar-text); font-size:16px; font-weight:600; letter-spacing:0; }
  .eyebrow {
    display:block; margin-top:3px; overflow:hidden; color:var(--ar-muted);
    font-size:11px; letter-spacing:.02em; text-overflow:ellipsis; white-space:nowrap;
  }
  #where {
    display:block; overflow:hidden; color:var(--ar-muted);
    font:11px/1.2 ui-monospace,Consolas,monospace; text-overflow:ellipsis; white-space:nowrap;
  }
  .statusline {
    flex:1; min-width:0; max-width:none; color:var(--ar-muted);
    font-size:12px; text-align:center; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
  }
  .statusline::before {
    content:""; display:inline-block; width:8px; height:8px; margin-right:7px;
    border-radius:50%; background:#aab3c1; box-shadow:0 0 0 4px rgba(170,179,193,.16);
  }
  .headerside { flex-direction:row; align-items:center; gap:7px; }
  .actionrow { flex-wrap:nowrap; gap:7px; }
  button, button.mini {
    min-height:30px; padding:5px 11px; border:1px solid var(--ar-line); border-radius:14px;
    color:var(--ar-muted); background:var(--ar-bg); box-shadow:none;
    font:14px/1 "Segoe UI",system-ui,sans-serif; font-weight:400;
  }
  button:hover, button.mini:hover {
    color:var(--ar-accent); border-color:var(--ar-accent); background:var(--ar-bg);
  }
  #drain-btn {
    color:#fff; border-color:var(--ar-accent); background:var(--ar-accent);
  }
  #drain-btn:hover { color:#fff; background:var(--accent-hover); }
  .theme-switch { display:flex; gap:5px; }
  .theme-switch button { min-width:58px; }
  .theme-switch button.on {
    color:#fff; border-color:var(--ar-accent); background:var(--ar-accent);
  }
  .tabbar {
    position:fixed; z-index:9;
    inset:var(--shell-header-height) auto 0 0; width:var(--shell-sidebar-width);
    padding:40px 10px 16px;
    display:flex; flex-direction:column; gap:5px; overflow-y:auto;
    background:var(--ar-sidebar); border:0; border-right:1px solid var(--ar-line);
  }
  .tabbar::before {
    content:"WORKSPACE"; margin:-19px 8px 6px; color:var(--ar-muted);
    font-size:10px; line-height:1; letter-spacing:.12em;
  }
  .tabbar button {
    display:flex; align-items:center; gap:10px; width:100%; min-height:38px; padding:0 10px;
    color:var(--ar-muted); border:0; border-radius:9px; background:transparent;
    font-size:15px; text-align:left; white-space:nowrap;
  }
  .tabbar button::before { width:15px; color:var(--ar-muted); text-align:center; font-size:15px; }
  .tabbar button[data-page="review"]::before { content:"▦"; }
  .tabbar button[data-page="activity"]::before { content:"◔"; }
  .tabbar button[data-page="settings"]::before { content:"⌘"; }
  .tabbar button:hover { color:var(--ar-text); border:0; background:transparent; }
  .tabbar button.on, .tabbar button.on:hover {
    color:var(--ar-accent); border:0; background:var(--ar-accent-soft);
  }
  main {
    height:calc(100vh - var(--shell-header-height));
    height:calc(100dvh - var(--shell-header-height));
    margin-left:var(--shell-sidebar-width); padding:0;
    overflow-y:auto; background:var(--ar-bg);
  }
  .page { min-height:100%; padding:0 var(--page-gutter) 28px; }
  .page-intro { padding:24px 0 17px; }
  .page-intro .kicker {
    margin-bottom:8px; color:var(--ar-muted); font-size:12px; letter-spacing:.12em;
  }
  .page-intro h2 { margin:0; font-size:28px; font-weight:500; letter-spacing:-.02em; }
  .page-intro p { margin:6px 0 0; color:var(--ar-muted); font-size:15px; }
  .intro-rule { height:1px; margin-top:25px; background:var(--ar-line); }
  .stats {
    display:grid; grid-template-columns:repeat(6,minmax(120px,1fr)); gap:10px;
    margin-top:17px; padding:0; border:0;
  }
  .stats > span {
    min-height:86px; padding:14px 13px; border-radius:20px; background:var(--ar-card);
    color:var(--ar-muted); font-size:13px;
  }
  .stats b {
    display:block; margin-top:4px; color:var(--ar-text); font-size:25px; font-weight:500;
  }
  .sechead { margin:0; padding:12px 2px; border-bottom:1px solid var(--ar-line); }
  .filters { width:100%; gap:10px; }
  .filters select, .filters input, .field input[type=text], .field select, td.act input {
    color:var(--ar-text); border-color:var(--ar-line); border-radius:9px; background:var(--ar-bg);
  }
  .filters select, .filters input { height:34px; font-size:14px; }
  .filters input { width:min(260px,100%); }
  #cand-count { margin-left:auto; color:var(--ar-muted); }
  #cands { overflow-x:auto; }
  table {
    border:0; border-radius:0; background:transparent; box-shadow:none;
  }
  th { color:var(--ar-muted); background:var(--ar-sidebar); }
  th, td { padding:10px 12px; border-color:var(--ar-line); }
  tr.row:hover td { background:color-mix(in srgb,var(--ar-card) 22%,transparent); }
  tr.detail td { background:var(--ar-card); }
  .meta, .logs, .empty {
    border-color:var(--ar-line); border-radius:16px; background:var(--ar-card); box-shadow:none;
  }
  .logs { background:var(--ar-sidebar); }
  .form { max-width:none; padding:0 0 16px; }
  .group {
    grid-template-columns:repeat(auto-fit,minmax(240px,1fr));
    gap:14px 18px; padding:18px 0; border-color:var(--ar-line);
  }
  .group:first-child { border-top:0; }
  .group h3 { color:var(--ar-muted); font-size:13px; }
  .field { color:var(--ar-muted); font-size:13px; }
  .field input[type=text], .field select { height:38px; font-size:14px; }
  .checkline, .actions { border-color:var(--ar-line); }
  #toast { border-color:var(--ar-line); border-radius:16px; background:var(--ar-bg); }
  :focus-visible { outline:2px solid var(--ar-accent); outline-offset:2px; }
  ::selection { color:var(--ar-text); background:var(--ar-accent-soft); }
  @media (max-width:1000px) {
    .stats { grid-template-columns:repeat(3,minmax(0,1fr)); }
    .statusline { text-align:left; }
    .theme-switch button { min-width:34px; width:34px; padding-inline:0; font-size:0; }
    .theme-switch button:first-child::after { content:"☼"; font-size:16px; }
    .theme-switch button:last-child::after { content:"◐"; font-size:16px; }
  }
  @media (max-width:680px) {
    body { padding-top:var(--mobile-shell-height); }
    header {
      height:var(--mobile-header-height); min-height:var(--mobile-header-height);
      padding:8px 12px; flex-wrap:wrap; gap:8px 12px;
    }
    .brand { width:auto; min-width:0; }
    .statusline { display:contents; }
    .statusline::before, .statusline > span:not(#err), .status-separator { display:none; }
    #err {
      position:fixed; z-index:20; top:calc(var(--mobile-shell-height) + 8px); right:12px;
      max-width:calc(100vw - 24px); padding:7px 10px;
      border:1px solid var(--bad); border-radius:12px; background:var(--ar-bg);
      white-space:normal;
    }
    .theme-switch { order:2; margin-left:auto; }
    .headerside { order:3; flex:1 0 100%; margin-left:0; overflow-x:auto; }
    .tabbar {
      inset:var(--mobile-header-height) 0 auto; width:auto;
      height:var(--mobile-tabs-height); padding:5px 10px;
      flex-direction:row; overflow-x:auto; border-right:0; border-bottom:1px solid var(--ar-line);
    }
    .tabbar::before { display:none; }
    .tabbar button { width:auto; min-width:max-content; min-height:36px; }
    main {
      height:calc(100vh - var(--mobile-shell-height));
      height:calc(100dvh - var(--mobile-shell-height));
      margin-left:0;
    }
    .page-intro { padding-top:18px; }
    .stats { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .filters > * { flex:1 1 140px; }
    #cand-count { flex-basis:100%; margin-left:0; }
    table { min-width:760px; }
  }
  @media (max-width:440px) {
    .actionrow { width:max-content; }
    .brand-copy .eyebrow, #where { display:none; }
    .stats { grid-template-columns:1fr; }
    .page { padding-inline:16px; }
  }
  @media (prefers-reduced-motion:reduce) {
    *, *::before, *::after { scroll-behavior:auto !important; transition-duration:.01ms !important; }
  }
</style>
</head>
<body>
<div class="chrome-shell">
  <header>
    <div class="brand">
      <div class="brand-mark">MM</div>
      <div class="brand-copy">
        <h1>memory-manager</h1>
        <span class="eyebrow">self-improvement memory control plane</span>
        <span class="mono" id="where"></span>
      </div>
    </div>
    <div class="statusline"><span id="drain-status"></span> <span id="review-status"></span> <span class="status-separator" id="status-separator" hidden>·</span> <span id="updated"></span> <span id="err">refresh failed — retrying</span></div>
    <div class="headerside">
      <div class="actionrow">
        <button type="button" id="drain-btn">Run drain</button>
        <button type="button" class="mini" id="llm-review-btn">LLM review</button>
        <button type="button" class="mini" id="apply-btn" hidden></button>
      </div>
    </div>
    <div class="theme-switch" aria-label="Color theme">
      <button type="button" id="theme-light">☼ Light</button>
      <button type="button" id="theme-dark">◐ Dark</button>
    </div>
  </header>
  <nav class="tabbar" aria-label="Dashboard views">
    <button type="button" data-page="review" class="on">Review queue</button>
    <button type="button" data-page="activity">Activity</button>
    <button type="button" data-page="settings">Settings</button>
  </nav>
</div>
<main>
<div class="page" id="page-settings" hidden>
  <div class="page-intro">
    <div class="kicker">RUNTIME CONFIGURATION</div>
    <h2>Settings</h2>
    <p>Provider routing, models, and local data boundaries.</p>
    <div class="intro-rule"></div>
  </div>
  <form class="form" id="settings-form">
    <div class="group">
      <h3>Extraction &amp; review</h3>
      <label class="field">provider
        <select id="s-extract-provider"><option value="">(inherit env/default)</option><option value="ollama">ollama</option><option value="openai">openai</option><option value="igor">igor (subscriptions)</option></select>
      </label>
      <div class="field" id="f-igor-account" hidden>
        <label for="s-igor-account">active Igor account</label>
        <select id="s-igor-account" required aria-describedby="igor-account-state"><option value="">Loading active Igor accounts…</option></select>
        <span class="hint" id="igor-account-state" aria-live="polite">loading</span>
        <span class="hint">MM can select active accounts but cannot log in, log out, or relabel them.</span>
        <span class="hint mono" id="igor-account-id"></span>
        <button type="button" class="mini" id="copy-igor-account" disabled>Copy full account ID</button>
        <button type="button" class="mini" id="refresh-igor-accounts">Refresh active accounts</button>
      </div>
      <label class="field">extraction model
        <select id="s-extract-model"></select>
        <span class="hint" id="h-extract-model"></span>
        <span class="hint bad" id="h-extract-empty" hidden>no models found for this provider — check the endpoint / igor install</span>
      </label>
      <label class="field">review model
        <select id="s-review-model"></select>
        <span class="hint" id="h-review-model"></span>
        <span class="hint">for the queue's "LLM review" — empty = extraction model</span>
      </label>
    </div>
    <div class="group">
      <h3>Embedding</h3>
      <label class="field">provider
        <select id="s-embed-provider"><option value="">(inherit env/default)</option><option value="ollama">ollama</option><option value="openai">openai</option><option value="local">local</option></select>
      </label>
      <label class="field">model
        <select id="s-embed-model"></select>
        <span class="hint warnnote">changing the embed model bumps the embedding version — promoted memories drop out of recall until re-embedded</span>
      </label>
    </div>
    <div class="group" id="g-openai" hidden>
      <h3>OpenAI-compatible endpoint</h3>
      <label class="field">base URL
        <input type="text" id="s-base" placeholder="https://api.openai.com/v1" autocomplete="off">
        <span class="hint" id="h-key"></span>
      </label>
    </div>
    <label class="checkline" id="f-allow" hidden><input type="checkbox" id="s-allow">
      <span>allow remote LLM — <span class="warnnote">memory/prompt data may leave this machine</span> (required for igor and for a non-loopback base URL; equivalent to SELF_IMPROVE_ALLOW_REMOTE_LLM=true)</span>
    </label>
    <div class="actions">
      <span id="save-msg"></span>
      <span class="hint">saves on change — applies to hooks/CLIs immediately; a running MCP server picks model changes up on restart</span>
    </div>
  </form>
</div>
<div class="page" id="page-review">
  <div class="page-intro">
    <div class="kicker">MEMORY OVERVIEW</div>
    <h2>Review queue</h2>
    <p>Inspect extracted memories, review model verdicts, and promotion readiness.</p>
    <div class="intro-rule"></div>
    <div class="stats" id="stats"></div>
  </div>
  <div class="sechead">
    <div class="filters">
      <select id="f-project"><option value="">all projects</option></select>
      <select id="f-state"><option value="">all states</option><option value="candidate">candidate</option><option value="validated">validated</option></select>
      <input type="search" id="f-q" placeholder="filter title / summary…" autocomplete="off">
      <span class="sub" id="cand-count"></span>
    </div>
  </div>
  <div id="cands"></div>
</div>
<div class="page" id="page-activity" hidden>
  <div class="page-intro">
    <div class="kicker">PIPELINE OBSERVABILITY</div>
    <h2>Activity</h2>
    <p>Recent hook events, provider status, and processing health.</p>
    <div class="intro-rule"></div>
  </div>
  <div class="meta" id="meta"></div>
  <div class="logs" id="logs"></div>
</div>
</main>
<div id="toast" hidden></div>
<script>${DASHBOARD_CLIENT}
</script>
</body>
</html>
`;
