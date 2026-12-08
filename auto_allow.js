(() => {
  'use strict';
  if (location.origin !== 'https://gemini.google.com' || window.top !== window) return;
  const VERSION = '2.2.0';
  const previous = window.__geminiAutoAllowV1;
  if (previous?.version === VERSION) return;
  previous?.dispose?.();

  const CARD = 'remy-confirmation-card-v2';
  const ALLOW = 'gem-button.primary-button button';
  const MODEL = '[data-test-id="bard-mode-menu-button"]';
  const STORAGE_KEY = 'gemini_auto_allow_mode_v1';
  const WARNING = '自动允许会批准当前及后续有效卡片，可能执行命令；仅在可信任务中开启。状态已持久化，关闭开关或退出启动器恢复手动。';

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

  let mode = readSavedMode();
  let disposed = false;
  let route = location.pathname + location.search;
  let clickedCards = new WeakSet();
  let pending = null;
  let host, toggle, modeLabel, status, observer, interval;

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
    return card.isConnected && button.isConnected && !clickedCards.has(card) &&
      button.closest(CARD) === card && /^(允许|Allow)$/i.test(label) &&
      !button.disabled && !button.matches(':disabled') && !blocked(button) &&
      rect.width > 0 && rect.height > 0;
  }

  function paint(message) {
    if (status && status.textContent !== message) status.textContent = message;
    if (toggle) {
      const checked = mode === 'auto' ? 'true' : 'false';
      if (toggle.getAttribute('aria-checked') !== checked) toggle.setAttribute('aria-checked', checked);
      toggle.title = `确认模式：${mode === 'auto' ? '自动允许' : '手动确认'} · ${message}\n${WARNING}`;
    }
    if (modeLabel && modeLabel.textContent !== (mode === 'auto' ? '自动允许' : '手动确认')) modeLabel.textContent = mode === 'auto' ? '自动允许' : '手动确认';
    if (host && host.getAttribute('data-mode') !== mode) host.setAttribute('data-mode', mode);
  }

  function manual(message = '手动确认', persist = false) {
    mode = 'manual';
    if (persist) writeSavedMode('manual');
    if (pending !== null) clearTimeout(pending);
    pending = null;
    paint(message);
  }

  function scan() {
    pending = null;
    if (disposed || mode !== 'auto') return;
    place();
    if (mode !== 'auto' || !host?.isConnected) return;
    const currentRoute = location.pathname + location.search;
    if (currentRoute !== route) {
      route = currentRoute;
      clickedCards = new WeakSet();
      paint('已切换页面，保持自动允许');
    }
    const candidates = [];
    for (const card of document.querySelectorAll(CARD)) {
      for (const button of card.querySelectorAll(ALLOW)) {
        if (eligible(button, card)) candidates.push({card, button});
      }
    }
    if (candidates.length !== 1) {
      paint(candidates.length ? '多个有效卡片，暂停自动允许' : '等待有效确认卡片');
      return;
    }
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
  }

  function schedule() {
    if (!disposed && mode === 'auto' && host?.isConnected && pending === null) {
      pending = setTimeout(scan, 150);
    }
  }

  function place() {
    if (disposed || !host) return;
    const scheme = document.body?.classList.contains('dark-theme') ? 'dark' :
      document.body?.classList.contains('light-theme') ? 'light' :
      getComputedStyle(document.documentElement).colorScheme === 'dark' ? 'dark' : 'light';
    if (host.style.colorScheme !== scheme) host.style.colorScheme = scheme;
    const model = [...document.querySelectorAll(MODEL)].find(button =>
      button.getBoundingClientRect().width > 0 &&
      getComputedStyle(button).visibility === 'visible');
    const container = model?.closest('.model-picker-container');
    const switcher = model?.closest('bard-mode-switcher');
    if (!container || switcher?.parentElement !== container) {
      if (host.isConnected) host.remove();
      if (pending !== null) { clearTimeout(pending); pending = null; }
      paint(mode === 'auto' ? '等待模型选择器，暂停自动允许' : '等待模型选择器，保持手动');
      return;
    }
    if (host.parentElement !== container) {
      const computed = getComputedStyle(model);
      host.style.font = computed.font;
      host.style.color = computed.color;
      container.insertBefore(host, switcher);
      if (mode === 'auto') {
        paint('自动允许已恢复');
        schedule();
      }
    }
  }

  function mount() {
    if (disposed || host) return;
    host = document.createElement('div');
    host.id = 'gemini-auto-allow-control-v1';
    host.style.cssText = 'display:inline-flex;align-items:center;flex:0 0 auto;margin-inline-end:6px;min-width:0;pointer-events:auto;';
    const shadow = host.attachShadow({mode: 'closed'});
    const style = document.createElement('style');
    style.textContent = ':host{font:500 12.5px system-ui;color:inherit}' +
      '.panel{display:inline-flex;align-items:center;min-width:0}' +
      'button{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 9px;font:500 12.5px system-ui;' +
      'color:inherit;background:transparent;border:1px solid transparent;border-radius:999px;box-sizing:border-box;' +
      'white-space:nowrap;cursor:pointer;outline-offset:2px}' +
      'button:hover{background:color-mix(in srgb,currentColor 6%,transparent)}' +
      'button:focus-visible{outline:2px solid light-dark(#1a73e8,#8ab4f8)}' +
      ':host([data-mode="auto"]) button{background:light-dark(rgba(245,158,11,.14),rgba(251,191,36,.15));' +
      'border-color:light-dark(rgba(217,119,6,.30),rgba(251,191,36,.34));color:light-dark(#92400e,#fcd34d)}' +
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
      '@media(max-width:480px){button{gap:5px;padding-inline:6px;font-size:12px}}';
    const panel = document.createElement('div');
    panel.className = 'panel';
    toggle = document.createElement('button');
    toggle.type = 'button';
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
    status = document.createElement('p');
    status.className = 'sr-only';
    status.setAttribute('role', 'status');
    status.textContent = mode === 'auto' ? '自动允许已恢复' : '手动确认';
    panel.append(toggle, status);
    shadow.append(style, panel);
    paint(mode === 'auto' ? '自动允许已恢复' : '手动确认');
    place();
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'aria-hidden', 'inert', 'class', 'style']
    });
    interval = setInterval(() => {
      place();
      const currentRoute = location.pathname + location.search;
      if (currentRoute !== route) {
        route = currentRoute;
        clickedCards = new WeakSet();
      }
      schedule();
    }, 500);
  }

  function dispose() {
    manual('手动确认', false);
    disposed = true;
    observer?.disconnect();
    clearInterval(interval);
    document.removeEventListener('DOMContentLoaded', mount);
    host?.remove();
    delete window.__geminiAutoAllowV1;
  }

  window.__geminiAutoAllowV1 = Object.freeze({
    dispose,
    version: VERSION,
    get mode() { return mode; }
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, {once: true});
  } else {
    mount();
  }
})();
