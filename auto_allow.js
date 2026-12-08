(() => {
  'use strict';
  if (location.origin !== 'https://gemini.google.com' || window.top !== window) return;
  const VERSION = '2.3.0';
  const previous = window.__geminiAutoAllowV1;
  if (previous?.version === VERSION) return;
  previous?.dispose?.();

  const CARD = 'remy-confirmation-card-v2';
  const ALLOW = 'gem-button.primary-button button';
  const MODEL = '[data-test-id="bard-mode-menu-button"]';
  const BADGE_NEEDS_INPUT = 'remy-goal-status-badge .needs-input';
  const EDITOR = 'input-area-v2 rich-textarea .ql-editor[role="textbox"]';
  const ATTACHMENTS = 'input-area-v2 file-preview,input-area-v2 uploader-file-preview,input-area-v2 [data-test-id="attachment-preview"]';
  const STORAGE_KEY = 'gemini_auto_allow_mode_v1';
  const CROSS_STORAGE_KEY = 'gemini_auto_allow_cross_session_v1';
  const WARNING = '自动允许会批准当前及后续有效卡片，可能执行命令；仅在可信任务中开启。状态已持久化，关闭开关或退出启动器恢复手动。';
  const CROSS_WARNING = '跨会话自动审批会监听侧边栏待确认的后台任务，在当前无草稿且空闲时短暂切换过去点击允许再切回。状态已持久化，关闭开关或主开关即停止。';

  const SCAN_DEBOUNCE_MS = 150;
  const INPUT_IDLE_MS = 2500;
  const HOP_NAV_TIMEOUT_MS = 3000;
  const HOP_CARD_TIMEOUT_MS = 3500;
  const HOP_POST_CLICK_MS = 600;
  const HOP_RETURN_TIMEOUT_MS = 2500;
  const POST_APPROVE_COOLDOWN_MS = 4000;
  const NON_CARD_COOLDOWN_MS = 60000;

  function readSavedMode() {
    try {
      return window.localStorage?.getItem(STORAGE_KEY) === 'auto' ? 'auto' : 'manual';
    } catch (_) {
      return 'manual';
    }
  }
  function writeSavedMode(next) {
    try {
      window.localStorage?.setItem(STORAGE_KEY, next === 'auto' ? 'auto' : 'manual');
    } catch (_) {}
  }
  function readSavedCross() {
    try {
      return window.localStorage?.getItem(CROSS_STORAGE_KEY) === 'on';
    } catch (_) {
      return false;
    }
  }
  function writeSavedCross(next) {
    try {
      window.localStorage?.setItem(CROSS_STORAGE_KEY, next ? 'on' : 'off');
    } catch (_) {}
  }

  let mode = readSavedMode();
  let crossSession = readSavedCross();
  let disposed = false;
  let route = location.pathname + location.search;
  let clickedCards = new WeakSet();
  let pending = null;
  let hop = null;
  let cooldowns = new Map();
  let lastUserInputAt = -Infinity;
  let isComposing = false;
  let host, toggle, crossToggle, modeLabel, status, observer, interval;

  function isMinimizedWindow() {
    return document.visibilityState === 'hidden' &&
      (Number(window.innerWidth) === 0 || Number(window.innerHeight) === 0);
  }

  function normalizeConvId(raw) {
    if (!raw) return null;
    const text = String(raw).trim();
    const fromAttr = /^c_([0-9a-zA-Z_-]+)$/.exec(text);
    if (fromAttr) return fromAttr[1].toLowerCase();
    const fromPath = /\/app\/([0-9a-zA-Z_-]+)/.exec(text);
    if (fromPath) return fromPath[1].toLowerCase();
    return null;
  }

  function currentConvId() {
    return normalizeConvId(location.pathname);
  }

  function normalizePath(href) {
    if (!href) return '';
    try {
      const parsed = new URL(href, location.origin);
      return parsed.pathname + parsed.search;
    } catch (_) {
      return String(href);
    }
  }

  function blocked(element) {
    for (let node = element; node; node = node.parentElement) {
      if (node.inert || node.hasAttribute('inert') || node.hasAttribute('disabled') ||
          node.getAttribute('aria-disabled') === 'true' ||
          node.getAttribute('aria-hidden') === 'true') return true;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' ||
          style.visibility === 'collapse' || style.pointerEvents === 'none' ||
          Number(style.opacity) === 0) return true;
    }
    return false;
  }

  function eligible(button, card) {
    const label = (button.innerText || '').trim();
    const rect = button.getBoundingClientRect();
    const sized = (rect.width > 0 && rect.height > 0) || isMinimizedWindow();
    return card.isConnected && button.isConnected && !clickedCards.has(card) &&
      button.closest(CARD) === card && /^(允许|Allow)$/i.test(label) &&
      !button.disabled && !button.matches(':disabled') && !blocked(button) &&
      sized;
  }

  function findCandidates() {
    const candidates = [];
    for (const card of document.querySelectorAll(CARD)) {
      for (const button of card.querySelectorAll(ALLOW)) {
        if (eligible(button, card)) candidates.push({card, button});
      }
    }
    return candidates;
  }

  function hasEditorDraft() {
    const editor = document.querySelector(EDITOR);
    if (editor) {
      const text = (editor.innerText || editor.textContent || '').replace(/[\u200B\uFEFF\s]+/g, '');
      if (text.length > 0) return true;
    }
    return !!document.querySelector(ATTACHMENTS);
  }

  function userRecentlyActive(now) {
    if (document.visibilityState === 'hidden') return false;
    if (isComposing) return true;
    return (now - lastUserInputAt) < INPUT_IDLE_MS;
  }

  function findSidebarNeedsInput() {
    const targets = [];
    const seen = new Set();
    const curId = currentConvId();
    for (const icon of document.querySelectorAll(BADGE_NEEDS_INPUT)) {
      if (!icon.isConnected) continue;
      const item = icon.closest('[data-conversation-id]') ||
        icon.closest('gem-nav-list-item') ||
        icon.closest('a[href]');
      if (!item) continue;
      const link = item.matches('a[href]') ? item : (item.querySelector('a[href]') || item.querySelector('a'));
      if (!link || !link.isConnected) continue;
      const href = link.getAttribute('href') || '';
      const convId = normalizeConvId(item.getAttribute('data-conversation-id')) || normalizeConvId(href);
      if (!convId || seen.has(convId)) continue;
      seen.add(convId);
      const isActive = link.getAttribute('aria-current') === 'page' ||
        Boolean(link.classList?.contains?.('is-active')) ||
        link.matches('.is-active') ||
        (curId !== null && convId === curId);
      targets.push({convId, link, href: normalizePath(href), isActive});
    }
    return targets;
  }

  function findSidebarLinkByConvId(convId, fallbackRoute) {
    if (convId) {
      for (const item of document.querySelectorAll('[data-conversation-id]')) {
        if (normalizeConvId(item.getAttribute('data-conversation-id')) === convId) {
          const link = item.matches('a[href]') ? item : (item.querySelector('a[href]') || item.querySelector('a'));
          if (link && link.isConnected) return link;
        }
      }
      for (const link of document.querySelectorAll('a[href]')) {
        if (normalizeConvId(link.getAttribute('href')) === convId && link.isConnected) return link;
      }
    }
    if (fallbackRoute) {
      for (const link of document.querySelectorAll('a[href]')) {
        if (normalizePath(link.getAttribute('href')) === fallbackRoute && link.isConnected) return link;
      }
    }
    return null;
  }

  function pruneCooldowns(targets, now) {
    const activeIds = new Set(targets.map(t => t.convId));
    for (const [convId, until] of cooldowns.entries()) {
      if (!activeIds.has(convId) || now >= until) cooldowns.delete(convId);
    }
  }

  function setCooldown(convId, ms, now) {
    if (convId) cooldowns.set(convId, now + ms);
  }

  function paint(message) {
    if (status && status.textContent !== message) status.textContent = message;
    if (toggle) {
      const checked = mode === 'auto' ? 'true' : 'false';
      if (toggle.getAttribute('aria-checked') !== checked) toggle.setAttribute('aria-checked', checked);
      toggle.title = `确认模式：${mode === 'auto' ? '自动允许' : '手动确认'} · ${message}\n${WARNING}`;
    }
    if (crossToggle) {
      const crossChecked = crossSession ? 'true' : 'false';
      if (crossToggle.getAttribute('aria-checked') !== crossChecked) crossToggle.setAttribute('aria-checked', crossChecked);
      crossToggle.title = `跨会话自动审批：${crossSession ? '已开启' : '已关闭'} · ${message}\n${CROSS_WARNING}`;
    }
    if (modeLabel && modeLabel.textContent !== (mode === 'auto' ? '自动允许' : '手动确认')) modeLabel.textContent = mode === 'auto' ? '自动允许' : '手动确认';
    if (host && host.getAttribute('data-mode') !== mode) host.setAttribute('data-mode', mode);
    const crossAttr = crossSession ? 'on' : 'off';
    if (host && host.getAttribute('data-cross') !== crossAttr) host.setAttribute('data-cross', crossAttr);
  }

  function cancelHop() {
    hop = null;
  }

  function manual(message = '手动确认', persist = false) {
    mode = 'manual';
    cancelHop();
    if (persist) writeSavedMode('manual');
    if (pending !== null) clearTimeout(pending);
    pending = null;
    paint(message);
  }

  function beginReturn(reason, now) {
    if (!hop) return;
    hop.phase = 'returning';
    hop.returnStartedAt = now;
    hop.returnReason = reason;
    const curRoute = location.pathname + location.search;
    if (curRoute === hop.returnRoute || (hop.returnConvId && currentConvId() === hop.returnConvId)) {
      cancelHop();
      paint(reason);
      return;
    }
    const backLink = findSidebarLinkByConvId(hop.returnConvId, hop.returnRoute);
    if (backLink) {
      try { backLink.click(); } catch (_) {}
    } else if (!hop.usedHistoryBack) {
      hop.usedHistoryBack = true;
      try { window.history?.back?.(); } catch (_) {}
    }
    paint(reason);
    schedule(250);
  }

  function advanceHop(now) {
    if (!hop) return false;
    if (mode !== 'auto' || !crossSession) {
      cancelHop();
      return false;
    }
    const curId = currentConvId();
    const curRoute = location.pathname + location.search;
    const atTarget = (curId !== null && curId === hop.targetConvId) ||
      (hop.targetHref && curRoute === hop.targetHref);
    const atReturn = curRoute === hop.returnRoute ||
      (hop.returnConvId !== null && curId === hop.returnConvId);

    if (hop.phase === 'going') {
      if (atTarget) {
        hop.phase = 'approving';
        hop.arrivedAt = now;
        paint('已切至后台会话，等待确认卡片');
        // Fall through immediately to check if card is already rendered.
      } else if (!atReturn) {
        // User manually navigated elsewhere while hop was in flight.
        setCooldown(hop.targetConvId, NON_CARD_COOLDOWN_MS, now);
        cancelHop();
        paint('检测到手动切换，已取消后台巡检');
        return true;
      } else if (now - hop.startedAt >= HOP_NAV_TIMEOUT_MS) {
        setCooldown(hop.targetConvId, NON_CARD_COOLDOWN_MS, now);
        cancelHop();
        paint('后台会话切换超时，已暂停该会话巡检');
        return true;
      } else {
        schedule(200);
        return true;
      }
    }

    if (hop.phase === 'approving') {
      if (!atTarget) {
        // User manually left target conversation.
        setCooldown(hop.targetConvId, NON_CARD_COOLDOWN_MS, now);
        cancelHop();
        paint('检测到手动切换，保持自动允许');
        return true;
      }
      if (!host?.isConnected) {
        if (now - hop.arrivedAt >= HOP_CARD_TIMEOUT_MS) {
          setCooldown(hop.targetConvId, NON_CARD_COOLDOWN_MS, now);
          beginReturn('后台会话未就绪，已切回原会话', now);
          return true;
        }
        schedule(200);
        return true;
      }
      const candidates = findCandidates();
      if (candidates.length === 1) {
        const {card, button} = candidates[0];
        if (mode !== 'auto' || !eligible(button, card)) return true;
        clickedCards.add(card);
        try {
          button.click();
          hop.approved = true;
          hop.approvedAt = now;
          paint('已在后台会话点击允许，准备切回');
        } catch (_) {
          setCooldown(hop.targetConvId, NON_CARD_COOLDOWN_MS, now);
          beginReturn('后台审批点击失败，已切回原会话', now);
          return true;
        }
        schedule(HOP_POST_CLICK_MS);
        return true;
      }
      if (candidates.length > 1) {
        setCooldown(hop.targetConvId, NON_CARD_COOLDOWN_MS, now);
        beginReturn('后台会话存在多个有效卡片，已跳过并切回', now);
        return true;
      }
      if (hop.approved) {
        if (now - hop.approvedAt >= HOP_POST_CLICK_MS) {
          setCooldown(hop.targetConvId, POST_APPROVE_COOLDOWN_MS, now);
          beginReturn('已完成后台审批并切回原会话', now);
        } else {
          schedule(Math.max(100, HOP_POST_CLICK_MS - (now - hop.approvedAt)));
        }
        return true;
      }
      if (now - hop.arrivedAt >= HOP_CARD_TIMEOUT_MS) {
        setCooldown(hop.targetConvId, NON_CARD_COOLDOWN_MS, now);
        beginReturn('后台会话无自动审批卡片，已跳过并切回', now);
        return true;
      }
      schedule(200);
      return true;
    }

    if (hop.phase === 'returning') {
      if (atReturn) {
        const reason = hop.returnReason || '已切回原会话';
        cancelHop();
        paint(reason);
        return true;
      }
      if (now - hop.returnStartedAt >= HOP_RETURN_TIMEOUT_MS) {
        cancelHop();
        paint('切回原会话超时，继续保持自动允许');
        return true;
      }
      schedule(200);
      return true;
    }

    return false;
  }

  function maybeStartCrossSessionHop(now) {
    if (mode !== 'auto' || !crossSession || hop || !host?.isConnected) return false;
    const targets = findSidebarNeedsInput();
    pruneCooldowns(targets, now);
    const next = targets.find(t => !t.isActive && !cooldowns.has(t.convId));
    if (!next) return false;
    if (hasEditorDraft()) {
      paint('后台会话待确认，当前有草稿暂缓切换');
      return true;
    }
    if (userRecentlyActive(now)) {
      paint('后台会话待确认，等待输入空闲后切换');
      schedule(500);
      return true;
    }
    hop = {
      phase: 'going',
      targetConvId: next.convId,
      targetHref: next.href,
      returnConvId: currentConvId(),
      returnRoute: location.pathname + location.search,
      startedAt: now,
      arrivedAt: 0,
      approved: false,
      approvedAt: 0,
      returnStartedAt: 0,
      returnReason: '',
      usedHistoryBack: false
    };
    paint('检测到后台会话待确认，正在短暂切换审批');
    try {
      next.link.click();
    } catch (_) {
      setCooldown(next.convId, NON_CARD_COOLDOWN_MS, now);
      cancelHop();
      paint('切换后台会话失败，已暂停该会话巡检');
      return true;
    }
    schedule(200);
    return true;
  }

  function scan() {
    pending = null;
    if (disposed || mode !== 'auto') return;
    place();
    if (mode !== 'auto') return;
    const now = Date.now();
    const currentRoute = location.pathname + location.search;
    if (currentRoute !== route) {
      route = currentRoute;
      if (!hop && host?.isConnected) paint('已切换页面，保持自动允许');
    }
    if (hop) {
      advanceHop(now);
      return;
    }
    if (!host?.isConnected) return;
    const candidates = findCandidates();
    if (candidates.length === 1) {
      const {card, button} = candidates[0];
      if (mode !== 'auto' || !eligible(button, card)) return;
      // Mark before click; a synchronous DOM mutation must not approve twice.
      clickedCards.add(card);
      try {
        button.click();
        paint('已点击允许；本卡片不重复点击');
      } catch (_) {
        paint('点击失败，等待下次重试');
      }
      return;
    }
    if (candidates.length > 1) {
      paint('多个有效卡片，暂停自动允许');
      return;
    }
    if (maybeStartCrossSessionHop(now)) return;
    paint('等待有效确认卡片');
  }

  function schedule(delay = SCAN_DEBOUNCE_MS) {
    if (!disposed && mode === 'auto' && (host?.isConnected || hop) && pending === null) {
      pending = setTimeout(scan, delay);
    }
  }

  function tick() {
    if (disposed) return false;
    place();
    if (mode !== 'auto') return false;
    if (pending !== null) {
      clearTimeout(pending);
      pending = null;
    }
    scan();
    return true;
  }

  function place() {
    if (disposed || !host) return;
    const scheme = document.body?.classList.contains('dark-theme') ? 'dark' :
      document.body?.classList.contains('light-theme') ? 'light' :
      getComputedStyle(document.documentElement).colorScheme === 'dark' ? 'dark' : 'light';
    if (host.style.colorScheme !== scheme) host.style.colorScheme = scheme;
    const minimized = isMinimizedWindow();
    const model = [...document.querySelectorAll(MODEL)].find(button =>
      (button.getBoundingClientRect().width > 0 && getComputedStyle(button).visibility === 'visible') ||
      (minimized && !blocked(button)));
    const container = model?.closest('.model-picker-container');
    const switcher = model?.closest('bard-mode-switcher');
    if (!container || switcher?.parentElement !== container) {
      if (host.isConnected) host.remove();
      if (!hop && pending !== null) { clearTimeout(pending); pending = null; }
      if (!hop) paint(mode === 'auto' ? '等待模型选择器，暂停自动允许' : '等待模型选择器，保持手动');
      return;
    }
    if (host.parentElement !== container) {
      const computed = getComputedStyle(model);
      host.style.font = computed.font;
      host.style.color = computed.color;
      container.insertBefore(host, switcher);
      if (mode === 'auto') {
        if (!hop) paint('自动允许已恢复');
        schedule();
      }
    }
  }

  function onUserActivity(event) {
    if (event && event.isTrusted === false) return;
    lastUserInputAt = Date.now();
  }
  function onCompositionStart() {
    isComposing = true;
    lastUserInputAt = Date.now();
  }
  function onCompositionEnd() {
    isComposing = false;
    lastUserInputAt = Date.now();
  }
  function onWindowBlur() {
    isComposing = false;
  }

  function mount() {
    if (disposed || host) return;
    host = document.createElement('div');
    host.id = 'gemini-auto-allow-control-v1';
    host.style.cssText = 'display:inline-flex;align-items:center;flex:0 0 auto;margin-inline-end:6px;min-width:0;pointer-events:auto;';
    const shadow = host.attachShadow({mode: 'closed'});
    const style = document.createElement('style');
    style.textContent = ':host{font:500 12.5px system-ui;color:inherit}' +
      '.panel{display:inline-flex;align-items:center;gap:4px;min-width:0}' +
      'button{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 9px;font:500 12.5px system-ui;' +
      'color:inherit;background:transparent;border:1px solid transparent;border-radius:999px;box-sizing:border-box;' +
      'white-space:nowrap;cursor:pointer;outline-offset:2px}' +
      'button:hover{background:color-mix(in srgb,currentColor 6%,transparent)}' +
      'button:focus-visible{outline:2px solid light-dark(#1a73e8,#8ab4f8)}' +
      ':host([data-mode="auto"]) button.main{background:light-dark(rgba(245,158,11,.14),rgba(251,191,36,.15));' +
      'border-color:light-dark(rgba(217,119,6,.30),rgba(251,191,36,.34));color:light-dark(#92400e,#fcd34d)}' +
      'button.cross{display:none;gap:5px;padding:0 8px;font-size:12px;opacity:.78;' +
      'border-color:light-dark(rgba(15,23,42,.12),rgba(255,255,255,.14))}' +
      ':host([data-mode="auto"]) button.cross{display:inline-flex}' +
      ':host([data-mode="auto"][data-cross="on"]) button.cross{opacity:1;' +
      'background:light-dark(rgba(245,158,11,.14),rgba(251,191,36,.15));' +
      'border-color:light-dark(rgba(217,119,6,.30),rgba(251,191,36,.34));color:light-dark(#92400e,#fcd34d)}' +
      '.dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:light-dark(#9aa0a6,#80868b)}' +
      ':host([data-cross="on"]) .dot{background:light-dark(#b45309,#fbbf24)}' +
      '.bolt{display:none;width:9px;height:14px;background:currentColor;' +
      'clip-path:polygon(55% 0,0 58%,43% 58%,25% 100%,100% 38%,57% 38%)}' +
      ':host([data-mode="auto"]) .bolt{display:inline-block}' +
      '.track{display:inline-block;position:relative;flex:0 0 26px;width:26px;height:16px;border-radius:999px;' +
      'background:light-dark(#c4c7c5,#5f6368);transition:background .15s ease}' +
      '.track::after{content:"";position:absolute;left:3px;top:3px;width:10px;height:10px;border-radius:50%;' +
      'background:#fff;transition:transform .15s ease}' +
      ':host([data-mode="auto"]) .track{background:light-dark(#b45309,#fbbf24)}' +
      ':host([data-mode="auto"]) .track::after{transform:translateX(10px);background:light-dark(#fff,#422006)}' +
      '.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;' +
      'clip-path:inset(50%);white-space:nowrap;border:0}' +
      '@media(prefers-reduced-motion:reduce){.track,.track::after{transition:none}}' +
      '@media(forced-colors:active){.track{forced-color-adjust:none;background:GrayText}.track::after{background:Canvas}:host([data-mode="auto"]) .track{background:Highlight}:host([data-mode="auto"]) .track::after{background:HighlightText}}' +
      '@media(prefers-contrast:more){button{border-color:CanvasText}button:focus-visible{outline-color:CanvasText}}' +
      '@media(max-width:480px){button{gap:5px;padding-inline:6px;font-size:12px}button.cross{padding-inline:6px;font-size:11.5px}}';
    const panel = document.createElement('div');
    panel.className = 'panel';
    toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'main';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', '自动允许');
    toggle.setAttribute('aria-checked', mode === 'auto' ? 'true' : 'false');
    const bolt = document.createElement('span');
    bolt.className = 'bolt';
    bolt.setAttribute('aria-hidden', 'true');
    modeLabel = document.createElement('span');
    const track = document.createElement('span');
    track.className = 'track'; track.setAttribute('aria-hidden', 'true');
    toggle.append(bolt, modeLabel, track);
    toggle.addEventListener('click', event => {
      // Only an actual user interaction may enable or disable automatic approvals.
      if (disposed || !host?.isConnected || !event.isTrusted) return;
      if (mode === 'auto') { manual('手动确认', true); return; }
      route = location.pathname + location.search;
      mode = 'auto';
      writeSavedMode('auto');
      paint('自动允许已开启');
      schedule();
    });
    crossToggle = document.createElement('button');
    crossToggle.type = 'button';
    crossToggle.className = 'cross';
    crossToggle.setAttribute('role', 'switch');
    crossToggle.setAttribute('aria-label', '跨会话自动审批');
    crossToggle.setAttribute('aria-checked', crossSession ? 'true' : 'false');
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('aria-hidden', 'true');
    const crossLabel = document.createElement('span');
    crossLabel.textContent = '跨会话';
    crossToggle.append(dot, crossLabel);
    crossToggle.addEventListener('click', event => {
      if (disposed || !host?.isConnected || !event.isTrusted || mode !== 'auto') return;
      crossSession = !crossSession;
      writeSavedCross(crossSession);
      if (!crossSession) cancelHop();
      cooldowns.clear();
      paint(crossSession ? '跨会话自动审批已开启' : '跨会话自动审批已关闭');
      if (crossSession) schedule();
    });
    status = document.createElement('p');
    status.className = 'sr-only';
    status.setAttribute('role', 'status');
    status.textContent = mode === 'auto' ? '自动允许已恢复' : '手动确认';
    panel.append(toggle, crossToggle, status);
    shadow.append(style, panel);
    paint(mode === 'auto' ? '自动允许已恢复' : '手动确认');
    place();
    document.addEventListener('keydown', onUserActivity, true);
    document.addEventListener('input', onUserActivity, true);
    document.addEventListener('pointerdown', onUserActivity, true);
    document.addEventListener('compositionstart', onCompositionStart, true);
    document.addEventListener('compositionend', onCompositionEnd, true);
    window.addEventListener?.('blur', onWindowBlur);
    observer = new MutationObserver(() => schedule());
    observer.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'aria-hidden', 'inert', 'class', 'style']
    });
    interval = setInterval(() => {
      place();
      const currentRoute = location.pathname + location.search;
      if (currentRoute !== route) route = currentRoute;
      schedule();
    }, 500);
  }

  function dispose() {
    manual('手动确认', false);
    disposed = true;
    cooldowns.clear();
    observer?.disconnect();
    clearInterval(interval);
    document.removeEventListener('DOMContentLoaded', mount);
    document.removeEventListener('keydown', onUserActivity, true);
    document.removeEventListener('input', onUserActivity, true);
    document.removeEventListener('pointerdown', onUserActivity, true);
    document.removeEventListener('compositionstart', onCompositionStart, true);
    document.removeEventListener('compositionend', onCompositionEnd, true);
    window.removeEventListener?.('blur', onWindowBlur);
    host?.remove();
    delete window.__geminiAutoAllowV1;
  }

  window.__geminiAutoAllowV1 = Object.freeze({
    dispose,
    tick,
    version: VERSION,
    get mode() { return mode; },
    get crossSession() { return crossSession; },
    get hopState() { return hop ? hop.phase : 'idle'; }
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, {once: true});
  } else {
    mount();
  }
})();
