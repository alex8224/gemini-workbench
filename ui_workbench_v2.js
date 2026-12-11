(() => {
  'use strict';
  const VERSION = '2.2.1';
  if (location.origin !== 'https://gemini.google.com' || window.top !== window) return;
  const previous = window.__geminiWorkbenchV1;
  if (previous?.version === VERSION) return;
  previous?.dispose?.();

  const CARD = 'remy-confirmation-card-v2';
  const ALLOW = 'gem-button.primary-button button';
  const STOP = 'input-area-v2 button[aria-label="Stop response"]';
  const EDITOR = 'input-area-v2 rich-textarea .ql-editor[role="textbox"]';
  const RESPONSE = 'model-response';
  const PLAN = 'button.remy-plan-pill';
  const BOTTOM = 'button[aria-label="Scroll to bottom"]';
  // 1.24.1 exposes the sidebar entry as a container with a data-test-id; 1.26.0
  // dropped that id and renders the entry itself as `<a href="/app">`. Match the
  // link shape (locale-independent) instead of a label so both builds resolve.
  const NEW_CHAT_LEGACY = '[data-test-id="new-chat-button"]';
  const NEW_CHAT_SCOPES = ['bard-sidenav', 'side-navigation-v2', '[data-test-id="side-nav"]'];
  const NEW_CHAT_PATH = /^(\/u\/\d+)?\/app\/?(?:\?.*)?$/;
  const SCROLL_OPTS = {capture: true, passive: true};
  const CSS = `
    :host{display:block;min-width:0;max-width:100%;box-sizing:border-box;
      font:500 12.5px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;
      color:light-dark(#1f1f1f,#e3e3e3);pointer-events:auto;container-type:inline-size}
    :host([data-state="idle"]){height:0!important;min-height:0!important;margin:0!important;overflow:hidden}
    .slot{display:flex;justify-content:center;padding:0 0 12px;min-width:0;box-sizing:border-box}
    .pill{display:inline-flex;align-items:center;gap:8px;max-width:100%;min-width:0;
      box-sizing:border-box;min-height:36px;padding:4px 6px 4px 13px;border-radius:999px;
      background:light-dark(rgba(255,255,255,.86),rgba(32,33,36,.88));
      border:1px solid light-dark(rgba(15,23,42,.08),rgba(255,255,255,.10));
      backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);
      box-shadow:0 4px 18px light-dark(rgba(79,70,229,.08),rgba(0,0,0,.36))}
    :host([data-state="history"]) .pill{padding:4px 6px}
    :host([data-state="pending"]) .pill{background:light-dark(rgba(245,158,11,.14),rgba(251,191,36,.15));
      border-color:light-dark(rgba(217,119,6,.30),rgba(251,191,36,.34));color:light-dark(#92400e,#fcd34d)}
    .dot{display:block;flex:0 0 7px;width:7px;height:7px;border-radius:50%;background:light-dark(#1a73e8,#8ab4f8)}
    :host([data-state="pending"]) .dot{background:light-dark(#d97706,#f59e0b)}
    :host([data-state="busy"]) .dot{animation:breathe 1.5s ease-in-out infinite}
    @keyframes breathe{50%{box-shadow:0 0 0 3px light-dark(rgba(26,115,232,.15),rgba(138,180,248,.18))}}
    .summary{white-space:nowrap;min-width:0}.detail{font-weight:400;opacity:.85}
    .sep{display:block;flex:0 0 1px;width:1px;height:14px;background:light-dark(rgba(15,23,42,.10),rgba(255,255,255,.14))}
    button{font:500 12px/1.4 system-ui;color:inherit;border:0;background:transparent;
      border-radius:999px;padding:5px 10px;min-height:28px;cursor:pointer;white-space:nowrap;flex:0 0 auto}
    button:hover{background:light-dark(rgba(15,23,42,.055),rgba(255,255,255,.07))}
    button:focus-visible{outline:2px solid light-dark(#1a73e8,#8ab4f8);outline-offset:1px}
    [hidden]{display:none!important}
    :host([data-state="pending"]) [data-action="pending"]{background:light-dark(rgba(245,158,11,.22),rgba(251,191,36,.24));font-weight:600}
    .sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
    @container(max-width:560px){.detail{display:none}.pill{gap:6px}}
    @container(max-width:360px){.pill{gap:4px;padding-inline:9px 4px;font-size:12px}button{padding-inline:7px}}
    @media(prefers-reduced-motion:reduce){.dot{animation:none!important}}
    @media(prefers-contrast:more){.pill{background:Canvas;color:CanvasText;border-color:CanvasText;box-shadow:none}button:focus-visible{outline-color:CanvasText}}
  `;
  const NAV_CSS = `
    :host{display:block;min-width:0;width:100%;color:inherit;font:400 13px/17px system-ui,-apple-system,"Segoe UI",sans-serif;container-type:inline-size}
    a{display:flex;align-items:center;gap:12px;height:32px;min-height:32px;padding:0 8px;margin:0;
      border-radius:24px;box-sizing:border-box;color:inherit;text-decoration:none;white-space:nowrap}
    a:hover{background:light-dark(rgba(15,23,42,.055),rgba(255,255,255,.07))}
    a:focus-visible{outline:2px solid light-dark(#1a73e8,#8ab4f8);outline-offset:-2px}
    .icon{display:inline-flex;align-items:center;justify-content:center;flex:0 0 20px;width:20px;height:20px;font-size:18px;font-weight:400;line-height:20px}
    .icon svg{display:block;width:18px;height:18px}
    .label{font-size:13px;font-weight:400;line-height:17px}
    @container(max-width:80px){.label{display:none}a{justify-content:center;padding:0}}
    @media(prefers-contrast:more){a:focus-visible{outline-color:CanvasText}}
  `;
  let disposed = false, host = null, navHost = null, navLink = null, ui = null;
  let observer = null, timer = null, interval = null, api = null;
  let state = 'idle', wasBusy = false;
  let quota = null, quotaHost = null, quotaUI = null, quotaSignature = '', quotaScope = '', popTimer = null;
  let blockedQuotaMarker = null;
  let quotaController = null, quotaFetchTimer = null, lastQuotaAttempt = 0, quotaInFlight = false;

  // Visibility does not imply viewport intersection: offscreen confirmation cards
  // must still be discoverable. Descendants may restore pointer-events to auto.
  function shown(node, actionable = false) {
    if (!node?.isConnected) return false;
    for (let p = node; p; p = p.parentElement) {
      if (p.inert || p.hasAttribute('inert') || p.hasAttribute('hidden') ||
          p.getAttribute('aria-hidden') === 'true') return false;
      if (actionable && (p.hasAttribute('disabled') || p.getAttribute('aria-disabled') === 'true')) return false;
      const s = getComputedStyle(p);
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' || Number(s.opacity) === 0) return false;
    }
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (!actionable ||
      (!node.disabled && !node.matches(':disabled') && getComputedStyle(node).pointerEvents !== 'none'));
  }

  // Same-origin read-only GET /usage SSR parser + native Usage page DOM fallback.
  // No credentials read, no storage writes, no cross-origin requests.
  const QUOTA_TTL = 5 * 60 * 1000;
  const QUOTA_FETCH_TTL = 15 * 60 * 1000;
  const QUOTA_REFRESH_INTERVAL = 4 * 60 * 1000;
  const QUOTA_AUTO_MIN_GAP = 30 * 1000;
  const QUOTA_MANUAL_MIN_GAP = 5 * 1000;
  const QUOTA_CSS = `
    :host{display:inline-flex;align-items:center;flex:0 0 auto;min-width:0;pointer-events:auto;
      font:500 12px system-ui;color:light-dark(#5f6368,#a8abb2)}
    .divider{height:14px;width:1px;background:light-dark(rgba(15,23,42,.08),rgba(255,255,255,.10));margin:0 4px}
    button.trigger{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 8px;border:1px solid transparent;
      border-radius:999px;font:inherit;font-variant-numeric:tabular-nums;background:transparent;color:inherit;cursor:pointer;white-space:nowrap}
    button.trigger:hover{background:light-dark(rgba(15,23,42,.055),rgba(255,255,255,.07))}
    button:focus-visible{outline:2px solid light-dark(#1a73e8,#8ab4f8);outline-offset:1px}
    .weekly{opacity:.65}.slash{opacity:.35}.ring{width:15px;height:15px;flex:0 0 15px;transform:rotate(-90deg)}
    .track{fill:none;stroke:light-dark(rgba(15,23,42,.08),rgba(255,255,255,.10));stroke-width:2.4}
    .fill{fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round}
    :host([data-level="warn"]) button.trigger{color:light-dark(#92400e,#fcd34d);background:light-dark(rgba(245,158,11,.14),rgba(251,191,36,.15));border-color:light-dark(rgba(217,119,6,.30),rgba(251,191,36,.34))}
    :host([data-level="crit"]) button.trigger{color:light-dark(#b91c1c,#fca5a5);background:light-dark(rgba(220,38,38,.11),rgba(248,113,113,.16));border-color:light-dark(rgba(220,38,38,.26),rgba(248,113,113,.32))}
    .card{position:fixed;inset:auto;margin:0;width:272px;max-width:calc(100vw - 24px);padding:14px 16px;box-sizing:border-box;
      color:light-dark(#1f1f1f,#e3e3e3);background:light-dark(rgba(255,255,255,.94),rgba(34,35,39,.96));
      border:1px solid light-dark(rgba(15,23,42,.08),rgba(255,255,255,.10));border-radius:16px;
      backdrop-filter:blur(20px) saturate(160%);box-shadow:0 12px 36px light-dark(rgba(15,23,42,.12),rgba(0,0,0,.48));font:12px/1.5 system-ui}
    .block+.block{margin-top:12px;padding-top:12px;border-top:1px solid light-dark(rgba(15,23,42,.08),rgba(255,255,255,.10))}
    .head{display:flex;justify-content:space-between;gap:8px;font-weight:600;font-variant-numeric:tabular-nums;margin-bottom:7px}
    .bar{height:5px;border-radius:999px;background:light-dark(rgba(15,23,42,.08),rgba(255,255,255,.10));overflow:hidden;margin-bottom:6px}
    .bar-fill{height:100%;border-radius:999px;background:currentColor}
    [data-level="warn"]{color:light-dark(#92400e,#fcd34d)}[data-level="crit"]{color:light-dark(#b91c1c,#fca5a5)}
    .reset,.source{font-size:11px;color:light-dark(#80868b,#a8abb2)}.source{margin-top:10px}
    .foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}
    a{color:light-dark(#1a73e8,#8ab4f8);text-decoration:none}
    a:hover{text-decoration:underline}
    button.refresh{font:500 11px/1.4 system-ui;color:light-dark(#1a73e8,#8ab4f8);border:0;background:transparent;
      border-radius:999px;padding:3px 8px;cursor:pointer}
    button.refresh:hover{background:light-dark(rgba(26,115,232,.08),rgba(138,180,248,.12))}
    button.refresh:disabled{opacity:.5;cursor:default}
    @media(prefers-contrast:more){.card{background:Canvas;color:CanvasText;border-color:CanvasText}button:focus-visible{outline-color:CanvasText}}
  `;
  function accountScope() { return (location.pathname.match(/^\/u\/\d+/) || [''])[0]; }
  function abortQuotaFetch() {
    clearTimeout(quotaFetchTimer); quotaFetchTimer = null;
    if (quotaController) { try { quotaController.abort(); } catch (_) {} quotaController = null; }
    quotaInFlight = false;
  }
  function clearQuota() { abortQuotaFetch(); closeQuota(); quota = null; quotaSignature = ''; }

  function formatResetTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const now = new Date(Date.now());
    const pad = n => String(n).padStart(2, '0');
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const sameDay = d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return `Resets at ${hhmm}`;
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `Resets on ${d.getDate()} ${months[d.getMonth()]} at ${hhmm}`;
  }

  function extractJsonArray(text, startIdx) {
    let depth = 0, inStr = false, esc = false;
    const limit = Math.min(text.length, startIdx + 8192);
    for (let i = startIdx; i < limit; i++) {
      const ch = text[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) return text.slice(startIdx, i + 1);
      }
    }
    return null;
  }

  function parseUsageHtml(html) {
    if (typeof html !== 'string' || !html) return null;
    const patterns = [/\\"getUsageInfo\\":\s*\{/, /"getUsageInfo":\s*\{/];
    for (const pat of patterns) {
      const m = pat.exec(html);
      if (!m) continue;
      const escaped = m[0].startsWith('\\"');
      const windowSlice = html.slice(m.index, m.index + 8192);
      const unescaped = escaped
        ? windowSlice.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
        : windowSlice;
      const poolsMatch = /"pools"\s*:\s*\[/.exec(unescaped);
      if (!poolsMatch) continue;
      const arrText = extractJsonArray(unescaped, poolsMatch.index + poolsMatch[0].length - 1);
      if (!arrText) continue;
      let pools;
      try { pools = JSON.parse(arrText); } catch (_) { continue; }
      if (!Array.isArray(pools)) continue;
      const pick = type => {
        const matches = pools.filter(p => p && p.poolType === type);
        if (matches.length !== 1) return null;
        const p = matches[0];
        if (typeof p.percentageUsed !== 'number' || !Number.isFinite(p.percentageUsed) ||
            p.percentageUsed < 0 || p.percentageUsed > 1.0001) return null;
        const reset = formatResetTime(p.gxu?.windowRefreshesAt);
        if (!reset) return null;
        return {percent: Math.min(100, Math.max(0, Math.floor(p.percentageUsed * 100))), reset};
      };
      const current = pick('GXU_FIVE_HOURLY'), weekly = pick('GXU_WEEKLY');
      if (current && weekly) return {current, weekly};
    }
    return null;
  }

  function fetchQuota({force = false} = {}) {
    if (disposed || typeof fetch !== 'function' || location.origin !== 'https://gemini.google.com') return;
    if (quotaInFlight) return;
    const now = Date.now();
    const minGap = force ? QUOTA_MANUAL_MIN_GAP : QUOTA_AUTO_MIN_GAP;
    if (lastQuotaAttempt && now - lastQuotaAttempt < minGap) return;
    const scope = accountScope();
    const url = `${scope}/usage`;
    if (!/^(?:\/u\/\d+)?\/usage$/.test(url)) return;
    lastQuotaAttempt = now;
    quotaInFlight = true;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    quotaController = controller;
    if (quotaUI?.refreshBtn) quotaUI.refreshBtn.disabled = true;
    const opts = {method: 'GET', credentials: 'same-origin', cache: 'no-store'};
    if (controller) opts.signal = controller.signal;
    Promise.resolve().then(() => fetch(url, opts)).then(resp => {
      if (!resp || !resp.ok) return null;
      return resp.text();
    }).then(html => {
      if (disposed || scope !== accountScope() || (controller && controller.signal.aborted)) return;
      const parsed = parseUsageHtml(html);
      if (!parsed) return;
      quotaSignature = JSON.stringify(['ssr', scope, parsed.current, parsed.weekly]);
      quota = {current: parsed.current, weekly: parsed.weekly, observedAt: Date.now(), source: 'same-origin-usage-ssr'};
      renderQuota();
    }).catch(() => {}).finally(() => {
      if (quotaController === controller) quotaController = null;
      quotaInFlight = false;
      if (quotaUI?.refreshBtn) quotaUI.refreshBtn.disabled = false;
    });
  }

  function scheduleQuotaFetch(delayMs = 0) {
    if (disposed || typeof fetch !== 'function' || quotaFetchTimer !== null) return;
    quotaFetchTimer = setTimeout(() => { quotaFetchTimer = null; fetchQuota(); }, delayMs);
  }

  function observeQuota() {
    const scope = accountScope();
    if (scope !== quotaScope) {
      clearQuota();
      quotaScope = scope;
      lastQuotaAttempt = 0;
      if (typeof fetch === 'function') scheduleQuotaFetch(100);
    }
    if (!/^(?:\/u\/\d+)?\/usage\/?$/.test(location.pathname)) return;
    const markers = [...document.querySelectorAll('[data-testid="usage-updated"]')].filter(n => shown(n));
    if (markers.length !== 1 || markers[0] === blockedQuotaMarker) return;
    const headings = [...document.querySelectorAll('strong')].filter(n => shown(n));
    function section(name) {
      const hs = headings.filter(n => n.textContent.trim() === name);
      if (hs.length !== 1) return null;
      for (let p = hs[0].parentElement, i = 0; p && i < 5; p = p.parentElement, i++) {
        const percent = [...p.querySelectorAll('strong')].filter(n => /^\d{1,3}% used$/.test(n.textContent.trim()));
        const resets = [...p.querySelectorAll('span')].filter(n => n.children.length === 0 && /^Resets (at|on) .{1,60}$/.test(n.textContent.trim()));
        if (percent.length === 1 && resets.length === 1) {
          const value = Number(percent[0].textContent.trim().split('%')[0]);
          if (value > 100) return null;
          return {percent: value, reset: resets[0].textContent.trim()};
        }
      }
      return null;
    }
    const current = section('Current usage'), weekly = section('Weekly limit');
    if (!current || !weekly) return;
    const updated = markers[0].textContent.trim();
    const age = updated === 'Updated just now' ? 0 : updated.match(/^Updated (\d+) min ago$/);
    if (age !== 0 && !age) return; // Unknown/localized update age is not assumed fresh.
    const ageMs = age === 0 ? 0 : Number(age[1]) * 60000;
    if (ageMs >= QUOTA_TTL) return;
    const signature = JSON.stringify([scope, current, weekly, updated]);
    if (signature !== quotaSignature) {
      quotaSignature = signature;
      quota = {current, weekly, observedAt: Date.now() - ageMs, source: 'native-usage-page-snapshot'};
    }
  }
  function level(value) { return value >= 90 ? 'crit' : value >= 75 ? 'warn' : 'normal'; }
  function freshQuota() {
    if (!quota) return false;
    const ttl = quota.source === 'same-origin-usage-ssr' ? QUOTA_FETCH_TTL : QUOTA_TTL;
    return Date.now() - quota.observedAt < ttl;
  }
  function closeQuota() {
    clearTimeout(popTimer); popTimer = null;
    if (typeof quotaUI?.card.hidePopover === 'function' && quotaUI.card.matches(':popover-open')) quotaUI.card.hidePopover();
    if (quotaUI) attribute(quotaUI.trigger, 'aria-expanded', 'false');
  }
  function openQuota(event) {
    if (disposed || event?.isTrusted !== true || !quotaHost?.isConnected || !freshQuota()) return;
    clearTimeout(popTimer); popTimer = null;
    const {card, trigger} = quotaUI;
    if (typeof card.showPopover !== 'function') return; // Native tooltip remains available.
    if (!card.matches(':popover-open')) card.showPopover();
    const r = trigger.getBoundingClientRect(), width = Math.min(272, window.innerWidth - 24);
    card.style.left = `${Math.max(12, Math.min(r.left, window.innerWidth - width - 12))}px`;
    card.style.top = `${Math.max(12, r.top - card.getBoundingClientRect().height - 12)}px`;
    attribute(trigger, 'aria-expanded', 'true');
  }
  function buildQuota() {
    quotaHost = document.createElement('div'); quotaHost.id = 'gemini-usage-v2';
    quotaHost.style.cssText = 'display:inline-flex;align-items:center;flex:0 0 auto;min-width:0;pointer-events:auto;';
    const root = quotaHost.attachShadow({mode: 'closed'}); create('style', root, QUOTA_CSS);
    create('span', root).className = 'divider';
    const trigger = create('button', root); trigger.type = 'button'; trigger.className = 'trigger';
    trigger.setAttribute('aria-label', '查看用量详情'); trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-controls', 'gemini-usage-detail'); trigger.setAttribute('aria-expanded', 'false');
    let fill = null;
    if (typeof document.createElementNS === 'function') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('class', 'ring'); svg.setAttribute('aria-hidden', 'true');
      for (const name of ['track', 'fill']) {
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        for (const [k, v] of Object.entries({cx: '8', cy: '8', r: '5.6', class: name})) circle.setAttribute(k, v);
        if (name === 'fill') { fill = circle; fill.setAttribute('stroke-dasharray', String(2 * Math.PI * 5.6)); }
        svg.append(circle);
      }
      trigger.append(svg);
    }
    const cur = create('span', trigger), slash = create('span', trigger, '/'); slash.className = 'slash';
    const week = create('span', trigger); week.className = 'weekly';
    const card = create('div', root); card.className = 'card'; card.id = 'gemini-usage-detail';
    card.setAttribute('popover', 'auto'); card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', 'Usage limits 详情');
    const blocks = {};
    for (const [key, title] of [['current', 'Current usage'], ['weekly', 'Weekly limit']]) {
      const block = create('section', card); block.className = 'block';
      const head = create('div', block); head.className = 'head'; create('span', head, title);
      const pct = create('span', head); const bar = create('div', block); bar.className = 'bar';
      bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', title); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
      const progress = create('div', bar); progress.className = 'bar-fill';
      const reset = create('div', block); reset.className = 'reset'; blocks[key] = {block, pct, bar, progress, reset};
    }
    const note = create('div', card); note.className = 'source';
    const foot = create('div', card); foot.className = 'foot';
    const link = create('a', foot, '打开 Usage limits'); link.setAttribute('href', `${accountScope()}/usage`);
    link.addEventListener('click', e => { if (disposed || e.isTrusted !== true) e.preventDefault(); });
    const refreshBtn = create('button', foot, '刷新'); refreshBtn.type = 'button'; refreshBtn.className = 'refresh';
    refreshBtn.setAttribute('data-action', 'quota-refresh'); refreshBtn.setAttribute('aria-label', '刷新用量');
    refreshBtn.addEventListener('click', e => {
      if (disposed || e.isTrusted !== true || !quotaHost?.isConnected) return;
      fetchQuota({force: true});
    });
    trigger.addEventListener('pointerenter', openQuota); trigger.addEventListener('focus', openQuota);
    trigger.addEventListener('click', openQuota);
    const later = () => { clearTimeout(popTimer); popTimer = setTimeout(closeQuota, 180); };
    trigger.addEventListener('pointerleave', later); card.addEventListener('pointerleave', later);
    card.addEventListener('pointerenter', () => { clearTimeout(popTimer); popTimer = null; });
    card.addEventListener('toggle', () => attribute(trigger, 'aria-expanded', card.matches(':popover-open') ? 'true' : 'false'));
    quotaUI = {trigger, cur, week, fill, card, blocks, note, link, refreshBtn};
  }
  function renderQuota() {
    observeQuota();
    const anchor = unique('input-area-v2 .leading-actions-wrapper');
    const small = anchor && anchor.closest('input-area-v2').getBoundingClientRect().width < 480;
    if (typeof fetch === 'function' && anchor && document.visibilityState !== 'hidden') {
      const staleForRefresh = !quota || Date.now() - quota.observedAt >= QUOTA_REFRESH_INTERVAL;
      if (staleForRefresh) fetchQuota();
    }
    if (!freshQuota() || !anchor || small) {
      closeQuota(); if (quotaHost.isConnected) quotaHost.remove(); return;
    }
    if (quotaHost.parentElement !== anchor) anchor.append(quotaHost);
    const scheme = getComputedStyle(host).colorScheme;
    if (quotaHost.style.colorScheme !== scheme) quotaHost.style.colorScheme = scheme;
    attribute(quotaHost, 'data-level', level(Math.max(quota.current.percent, quota.weekly.percent)));
    setText(quotaUI.cur, `${quota.current.percent}%`); setText(quotaUI.week, `${quota.weekly.percent}%`);
    if (quotaUI.fill) attribute(quotaUI.fill, 'stroke-dashoffset', String(2 * Math.PI * 5.6 * (1 - quota.current.percent / 100)));
    for (const key of ['current', 'weekly']) {
      const data = quota[key], b = quotaUI.blocks[key];
      attribute(b.block, 'data-level', level(data.percent)); setText(b.pct, `${data.percent}% used`);
      attribute(b.bar, 'aria-valuenow', String(data.percent));
      const width = `${data.percent}%`; if (b.progress.style.width !== width) b.progress.style.width = width;
      setText(b.reset, data.reset);
    }
    const minutes = Math.max(0, Math.floor((Date.now() - quota.observedAt) / 60000));
    const isSsr = quota.source === 'same-origin-usage-ssr';
    const ageLabel = minutes === 0 ? '刚刚更新' : `${minutes} 分钟前更新`;
    setText(quotaUI.note, isSsr
      ? `来源：同源 Usage limits · ${ageLabel}`
      : `来源：原生 Usage limits · ${minutes} 分钟前快照，非实时；5 分钟后隐藏`);
    hide(quotaUI.refreshBtn, typeof fetch !== 'function');
    quotaUI.trigger.title = isSsr
      ? `用量 ${quota.current.percent}% / ${quota.weekly.percent}% · ${ageLabel}\n${quota.current.reset}\n${quota.weekly.reset}`
      : `用量快照 ${quota.current.percent}% / ${quota.weekly.percent}% · ${minutes} 分钟前；非实时\n${quota.current.reset}\n${quota.weekly.reset}`;
    attribute(quotaUI.link, 'href', `${accountScope()}/usage`);
  }
  function unique(selector, actionable = false) {
    const nodes = [...document.querySelectorAll(selector)].filter(n => shown(n, actionable));
    return nodes.length === 1 ? nodes[0] : null;
  }
  function pendingCards() {
    return [...document.querySelectorAll(CARD)].filter(card => {
      if (!shown(card)) return false;
      return [...card.querySelectorAll(ALLOW)].filter(b => b.closest(CARD) === card &&
        shown(b, true) && /^(Allow|允许)$/i.test((b.innerText || '').trim())).length === 1;
    });
  }
  function generating() { return [...document.querySelectorAll(STOP)].some(n => shown(n)); }
  function latestResponse() {
    const nodes = [...document.querySelectorAll(RESPONSE)].filter(n => shown(n));
    return nodes[nodes.length - 1] || null;
  }
  function nativeCopy(response) {
    if (!response) return null;
    const nodes = [...response.querySelectorAll('copy-button button')]
      .filter(n => n.closest(RESPONSE) === response && shown(n, true));
    return nodes.length === 1 ? nodes[0] : null;
  }
  function trusted(event) { return !disposed && event?.isTrusted === true && host?.isConnected; }
  function setText(node, value) { if (node.textContent !== value) node.textContent = value; }
  function attribute(node, name, value) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
  function hide(node, value) {
    if (node.hidden !== value) node.hidden = value;
  }
  function create(tag, parent, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (parent) parent.append(node);
    return node;
  }
  function scroll(node) {
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    node?.scrollIntoView({block: 'center', behavior: reduce ? 'auto' : 'smooth'});
  }

  const actions = {
    pending(event) {
      if (!trusted(event)) return;
      scroll(pendingCards()[0]); // Never invoke an approval or denial action.
    },
    plan(event) {
      if (!trusted(event) || pendingCards().length || !generating()) return;
      unique(PLAN, true)?.click();
    },
    reply(event) {
      if (!trusted(event)) return;
      scroll(latestResponse());
    },
    bottom(event) {
      if (!trusted(event)) return;
      unique(BOTTOM, true)?.click();
    },
    copy(event) {
      if (!trusted(event) || generating() || pendingCards().length || !unique(BOTTOM, true)) return;
      nativeCopy(latestResponse())?.click(); // No clipboard success is claimed.
    }
  };

  function buildCapsule() {
    host = document.createElement('div');
    host.id = 'gemini-ui-workbench-v1';
    host.style.cssText = 'display:block;width:100%;max-width:100%;min-width:0;box-sizing:border-box;pointer-events:auto;';
    attribute(host, 'data-version', VERSION);
    attribute(host, 'data-state', 'idle');
    const shadow = host.attachShadow({mode: 'closed'});
    create('style', shadow, CSS);
    const slot = create('div', shadow); slot.className = 'slot';
    const pill = create('div', slot); pill.className = 'pill';
    pill.setAttribute('role', 'group'); pill.setAttribute('aria-label', '当前任务快捷操作');
    const dot = create('span', pill); dot.className = 'dot'; dot.setAttribute('aria-hidden', 'true');
    const summary = create('span', pill); summary.className = 'summary';
    const title = create('span', summary); title.setAttribute('data-role', 'title');
    const detail = create('span', summary); detail.className = 'detail';
    const busySep = create('span', pill); busySep.className = 'sep'; busySep.setAttribute('aria-hidden', 'true');
    const buttons = {};
    const defs = [
      ['pending', '定位卡片 ↗'],
      ['plan', '任务详情'],
      ['reply', '最新回复 ↓'],
      ['bottom', '回到底部 ↓'],
      ['copy', '复制最新回复']
    ];
    let histSep = null;
    for (const [name, label] of defs) {
      if (name === 'copy') {
        histSep = create('span', pill); histSep.className = 'sep'; histSep.setAttribute('aria-hidden', 'true');
      }
      const b = create('button', pill, label); b.type = 'button';
      b.setAttribute('data-action', name); b.setAttribute('aria-label', label);
      b.addEventListener('click', actions[name]); buttons[name] = b;
    }
    const live = create('span', shadow); live.className = 'sr-only';
    live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite'); live.setAttribute('aria-atomic', 'true');
    ui = {slot, pill, dot, summary, title, detail, busySep, histSep, buttons, live};
  }

  function buildNewTask() {
    navHost = document.createElement('div'); navHost.id = 'gemini-new-task-v1';
    navHost.style.cssText = 'display:block;width:100%;min-width:0;box-sizing:border-box;pointer-events:auto;';
    attribute(navHost, 'data-version', VERSION);
    const root = navHost.attachShadow({mode: 'closed'});
    create('style', root, NAV_CSS);
    navLink = create('a', root); navLink.setAttribute('aria-label', 'New task');
    navLink.title = '直接打开新的 Task，不发送消息；需要账号具有 Task 权限';
    const icon = create('span', navLink); icon.className = 'icon'; icon.setAttribute('aria-hidden', 'true');
    if (typeof document.createElementNS === 'function') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 20 20'); svg.setAttribute('fill', 'none'); svg.setAttribute('aria-hidden', 'true');
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M10 4.25v11.5M4.25 10h11.5'); p.setAttribute('stroke', 'currentColor');
      p.setAttribute('stroke-width', '1.6'); p.setAttribute('stroke-linecap', 'round');
      svg.append(p); icon.append(svg);
    } else icon.textContent = '+';
    create('span', navLink, 'New task').className = 'label';
    navLink.addEventListener('click', event => {
      if (disposed || !navHost?.isConnected || event.isTrusted !== true) { event.preventDefault(); return; }
      const editor = unique(EDITOR);
      const hasAttachment = document.querySelector('input-area-v2 file-preview,input-area-v2 uploader-file-preview,input-area-v2 [data-test-id="attachment-preview"]');
      if ((editor?.innerText || '').trim() || hasAttachment || editor?.querySelector('img') || generating() || pendingCards().length || (window.__geminiSteerQueueV1?.count || 0) > 0) {
        if (!window.confirm('新建 Task 将离开当前页面。请先保存草稿或处理进行中的任务，仍要继续吗？')) event.preventDefault();
      }
    });
  }
  function theme() {
    const source = document.querySelector('input-area-v2') || document.documentElement;
    const native = getComputedStyle(source).colorScheme;
    // light-dark follows the actual host theme, not the operating-system default.
    const dark = native === 'dark' || document.body?.classList.contains('dark-theme');
    const scheme = dark ? 'dark' : 'light';
    for (const node of [host, navHost]) if (node && node.style.colorScheme !== scheme) node.style.colorScheme = scheme;
  }
  function place() {
    const area = unique('input-area-v2');
    if (area?.parentElement) {
      if (host.parentElement !== area.parentElement || host.nextElementSibling !== area) area.parentElement.insertBefore(host, area);
    } else if (host.isConnected) host.remove();
    const anchor = newChatAnchor();
    const link = anchor && (anchor.matches('a[href]') ? anchor : anchor.querySelector('a'));
    const path = link?.getAttribute('href') || '';
    const match = path.match(/^(\/u\/\d+)?\/app\/?(?:\?.*)?$/);
    if (anchor?.parentElement && match) {
      attribute(navLink, 'href', `${match[1] || ''}/app?feature=agent`);
      if (navHost.parentElement !== anchor.parentElement || anchor.nextElementSibling !== navHost) anchor.parentElement.insertBefore(navHost, anchor.nextElementSibling);
    } else if (navHost.isConnected) navHost.remove();
    theme();
  }
  function newChatAnchor() {
    const legacy = unique(NEW_CHAT_LEGACY);
    if (legacy) return legacy;
    // Conversation links look like `/app/<id>` and must never be treated as the
    // new-chat entry, so require the exact `/app` (optionally account-scoped).
    for (const scope of NEW_CHAT_SCOPES) {
      const links = [...document.querySelectorAll(`${scope} a[href]`)]
        .filter(node => shown(node) && NEW_CHAT_PATH.test(node.getAttribute('href') || ''));
      if (links.length === 1) return links[0];
    }
    return null;
  }
  function refresh() {
    if (disposed || !host) return;
    place();
    renderQuota();
    const cards = pendingCards(), busy = generating(), response = latestResponse();
    if (wasBusy && !busy && typeof fetch === 'function') scheduleQuotaFetch(1500);
    wasBusy = busy;
    const bottom = unique(BOTTOM, true);
    state = cards.length ? 'pending' : busy ? 'busy' : bottom && response ? 'history' : 'idle';
    attribute(host, 'data-state', state);
    hide(ui.slot, state === 'idle');
    hide(ui.dot, state === 'history');
    hide(ui.summary, state === 'history' || state === 'idle');
    const title = state === 'pending' ? `待确认 ${cards.length} 项` : state === 'busy' ? '正在执行任务' : '';
    setText(ui.title, title);
    ui.title.className = state === 'busy' ? 'busy-label' : '';
    setText(ui.detail, state === 'pending' ? ' · 有操作等待你允许' : '');
    const visible = {
      pending: state === 'pending',
      plan: state === 'busy' && !!unique(PLAN, true),
      reply: state === 'busy' && !!response,
      bottom: state === 'history',
      copy: state === 'history' && !!nativeCopy(response)
    };
    hide(ui.busySep, !(state === 'busy' && (visible.plan || visible.reply)));
    hide(ui.histSep, !(state === 'history' && visible.bottom && visible.copy));
    for (const [name, b] of Object.entries(ui.buttons)) hide(b, !visible[name]);
    setText(ui.live, state === 'pending' ? title : state === 'busy' ? title : '');
  }
  function schedule() {
    if (disposed || timer !== null) return;
    timer = setTimeout(() => { timer = null; refresh(); }, 100);
  }
  function onVisibility() {
    if (disposed || document.visibilityState !== 'visible' || typeof fetch !== 'function') return;
    if (!quota || Date.now() - quota.observedAt >= 60 * 1000) fetchQuota();
  }
  function mount() {
    if (disposed || host) return;
    buildCapsule(); buildNewTask(); buildQuota(); refresh();
    observer = new MutationObserver(records => {
      if (records.some(r => ![host, navHost, quotaHost].some(n => n === r.target || n.contains(r.target)))) schedule();
    });
    observer.observe(document.documentElement, {subtree: true, childList: true, attributes: true,
      attributeFilter: ['class', 'disabled', 'aria-disabled', 'aria-hidden', 'inert', 'hidden', 'style']});
    document.addEventListener('scroll', schedule, SCROLL_OPTS);
    document.addEventListener('visibilitychange', onVisibility);
    interval = setInterval(refresh, 750);
    document.addEventListener('click', accountBoundary, true);
  }
  function accountBoundary(event) {
    const node = event.target;
    if (!node?.closest) return;
    const href = node.closest('a[href]')?.getAttribute('href') || '';
    if (node.closest('.mavatar-footer-left') || /^\/u\/\d+(?:\/|$)/.test(href)) {
      blockedQuotaMarker = document.querySelector('[data-testid="usage-updated"]');
      clearQuota();
      lastQuotaAttempt = 0;
      quotaHost?.remove();
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    observer?.disconnect(); clearInterval(interval); clearTimeout(timer);
    document.removeEventListener('scroll', schedule, SCROLL_OPTS);
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('DOMContentLoaded', mount);
    host?.remove(); navHost?.remove();
    abortQuotaFetch(); closeQuota(); quotaHost?.remove();
    document.removeEventListener('click', accountBoundary, true);
    if (window.__geminiWorkbenchV1 === api) delete window.__geminiWorkbenchV1;
  }
  api = Object.freeze({version: VERSION, dispose,
    get mounted() { return !!host?.isConnected; },
    get state() { return state; },
    get quotaSource() { return freshQuota() ? quota.source : 'unavailable'; }
  });
  window.__geminiWorkbenchV1 = api;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, {once: true});
  else mount();
})();
