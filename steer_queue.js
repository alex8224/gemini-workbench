(() => {
  'use strict';
  const VERSION = '1.0.2';
  if (location.origin !== 'https://gemini.google.com' || window.top !== window) return;
  const previous = window.__geminiSteerQueueV1;
  if (previous?.version === VERSION) return;
  previous?.dispose?.();

  const EDITOR = 'input-area-v2 rich-textarea .ql-editor[role="textbox"]';
  const CARD = 'remy-confirmation-card-v2';
  const ALLOW = 'gem-button.primary-button button';
  const ATTACHMENTS = 'input-area-v2 file-preview,input-area-v2 uploader-file-preview,input-area-v2 [data-test-id="attachment-preview"]';
  const SETTLE_MS = 1800;
  const SEND_READY_MS = 120;
  const SEND_READY_TIMEOUT_MS = 1000;
  const DISPATCH_CONFIRM_MS = 3000;
  const STOP_WAIT_MS = 3500;
  const POLL_MS = 200;

  const CSS = `
    :host{display:block;min-width:0;max-width:100%;box-sizing:border-box;
      font:500 12.5px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;
      color:light-dark(#1f1f1f,#e3e3e3);pointer-events:auto;container-type:inline-size}
    :host([data-visible="false"]){height:0!important;min-height:0!important;margin:0!important;overflow:hidden}
    .slot{display:flex;justify-content:center;padding:0 0 10px;min-width:0;box-sizing:border-box}
    .tray{width:min(720px,100%);min-width:0;box-sizing:border-box;border-radius:16px;
      background:light-dark(rgba(255,255,255,.88),rgba(32,33,36,.90));
      border:1px solid light-dark(rgba(15,23,42,.08),rgba(255,255,255,.10));
      backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);
      box-shadow:0 4px 18px light-dark(rgba(79,70,229,.08),rgba(0,0,0,.36));overflow:hidden}
    :host([data-state="paused"]) .tray,:host([data-state="draft-blocked"]) .tray{
      border-color:light-dark(rgba(217,119,6,.30),rgba(251,191,36,.34))}
    .head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:34px;
      padding:4px 8px 4px 12px;border-bottom:1px solid light-dark(rgba(15,23,42,.06),rgba(255,255,255,.08))}
    .head-left{display:inline-flex;align-items:center;gap:7px;min-width:0;flex:1 1 auto}
    .dot{display:block;flex:0 0 7px;width:7px;height:7px;border-radius:50%;background:light-dark(#1a73e8,#8ab4f8)}
    :host([data-state="paused"]) .dot,:host([data-state="draft-blocked"]) .dot{background:light-dark(#d97706,#f59e0b)}
    :host([data-state="settling"]) .dot,:host([data-state="dispatching"]) .dot{animation:pulse 1.2s ease-in-out infinite}
    @keyframes pulse{50%{box-shadow:0 0 0 3px light-dark(rgba(26,115,232,.16),rgba(138,180,248,.20))}}
    .title{font-weight:600;white-space:nowrap}
    .status{font-weight:400;font-size:12px;color:light-dark(#5f6368,#a8abb2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
    :host([data-state="paused"]) .status,:host([data-state="draft-blocked"]) .status{color:light-dark(#92400e,#fcd34d)}
    .head-actions{display:inline-flex;align-items:center;gap:2px;flex:0 0 auto}
    .list{display:flex;flex-direction:column;max-height:132px;overflow-y:auto;padding:4px 6px}
    .row{display:flex;align-items:center;gap:8px;min-height:32px;padding:2px 6px;border-radius:10px;min-width:0}
    .row:hover{background:light-dark(rgba(15,23,42,.04),rgba(255,255,255,.05))}
    .idx{flex:0 0 auto;font-size:11px;font-variant-numeric:tabular-nums;color:light-dark(#80868b,#9aa0a6);min-width:16px}
    .text{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:400}
    .row-actions{display:inline-flex;align-items:center;gap:2px;flex:0 0 auto}
    button{font:500 12px/1.3 system-ui;color:inherit;border:0;background:transparent;
      border-radius:999px;padding:4px 8px;min-height:26px;cursor:pointer;white-space:nowrap;flex:0 0 auto}
    button:hover{background:light-dark(rgba(15,23,42,.06),rgba(255,255,255,.08))}
    button:focus-visible{outline:2px solid light-dark(#1a73e8,#8ab4f8);outline-offset:1px}
    button.icon-btn{padding:4px 6px;min-width:26px;font-size:12px}
    button.steer-btn{color:light-dark(#92400e,#fcd34d)}
    button.steer-btn:hover{background:light-dark(rgba(245,158,11,.15),rgba(251,191,36,.18))}
    .foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 12px 5px;
      font-size:11px;color:light-dark(#80868b,#9aa0a6);border-top:1px solid light-dark(rgba(15,23,42,.05),rgba(255,255,255,.06))}
    .notice{padding:6px 12px;font-size:12px;color:light-dark(#92400e,#fcd34d);
      background:light-dark(rgba(245,158,11,.10),rgba(251,191,36,.12))}
    [hidden]{display:none!important}
    .sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
    @container(max-width:440px){.foot{display:none}.head{padding-inline:8px 4px}.status{display:none}}
    @media(prefers-reduced-motion:reduce){.dot{animation:none!important}}
    @media(prefers-contrast:more){.tray{background:Canvas;color:CanvasText;border-color:CanvasText;box-shadow:none}button:focus-visible{outline-color:CanvasText}}
  `;

  let disposed = false;
  let host = null;
  let ui = null;
  let observer = null;
  let interval = null;
  let renderTimer = null;
  let noticeTimer = null;
  let nextId = 1;
  let lastConvKey = '';
  let dispatching = false;
  let noticeText = '';
  let api = null;

  /** @type {Map<string, {items: Array<{id: number, text: string, createdAt: number}>, paused: boolean, pauseReason: string, settleSince: number}>} */
  const queues = new Map();

  function accountScope(pathname = location.pathname) {
    return (pathname.match(/^\/u\/\d+/) || [''])[0];
  }

  function convKey(pathname = location.pathname) {
    const clean = (pathname || '/app').replace(/\/+$/, '') || '/app';
    return clean;
  }

  function isBlankAppRoute(key) {
    return /^(?:\/u\/\d+)?\/app$/.test(key);
  }

  function isConversationRoute(key) {
    return /^(?:\/u\/\d+)?\/app\/[^/]+$/.test(key);
  }

  function getEntry(key = convKey(), createIfMissing = false) {
    let entry = queues.get(key);
    if (!entry && createIfMissing) {
      entry = {items: [], paused: false, pauseReason: '', settleSince: 0};
      queues.set(key, entry);
    }
    return entry || null;
  }

  function syncRouteMigration() {
    const current = convKey();
    if (lastConvKey && current !== lastConvKey) {
      if (isBlankAppRoute(lastConvKey) && isConversationRoute(current) &&
          accountScope(lastConvKey) === accountScope(current)) {
        const oldEntry = queues.get(lastConvKey);
        if (oldEntry && oldEntry.items.length > 0 && !queues.has(current)) {
          queues.set(current, oldEntry);
          queues.delete(lastConvKey);
        }
      }
    }
    lastConvKey = current;
    return current;
  }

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

  function unique(selector, actionable = false) {
    const nodes = [...document.querySelectorAll(selector)].filter(n => shown(n, actionable));
    return nodes.length === 1 ? nodes[0] : null;
  }

  function findEditor() {
    return unique(EDITOR);
  }

  function readEditorText(editor) {
    if (!editor) return '';
    const raw = typeof editor.innerText === 'string' ? editor.innerText : (editor.textContent || '');
    return raw.replace(/\u200b/g, '').trim();
  }

  function hasAttachments(editor) {
    return !!(document.querySelector(ATTACHMENTS) || editor?.querySelector('img'));
  }

  function buttonIconName(button) {
    const icon = button?.querySelector?.('mat-icon');
    if (!icon) return '';
    return (icon.getAttribute('data-mat-icon-name') || icon.textContent || '').trim().toLowerCase();
  }

  function isStopButton(button) {
    if (!button) return false;
    const aria = (button.getAttribute('aria-label') || '').trim();
    if (/^(Stop response|Stop generating|停止回答|停止生成)$/i.test(aria)) return true;
    if (button.matches?.('button.stop') || button.closest?.('.send-button.stop')) return true;
    if (buttonIconName(button) === 'stop' && button.closest?.('input-area-v2')) return true;
    return false;
  }

  function isSendButton(button) {
    if (!button || isStopButton(button)) return false;
    const aria = (button.getAttribute('aria-label') || '').trim();
    if (/stop|停止/i.test(aria)) return false;
    if (/^(Send message|Send|Submit|发送消息|发送)$/i.test(aria)) return true;
    if (button.closest?.('.send-button:not(.stop)') || button.matches?.('button.send-button:not(.stop)')) return true;
    if (buttonIconName(button) === 'send' && button.closest?.('input-area-v2')) return true;
    return false;
  }

  function findStopButton(actionable = false) {
    const area = unique('input-area-v2');
    if (!area) return null;
    const matches = [...area.querySelectorAll('button')].filter(b => isStopButton(b) && shown(b, actionable));
    return matches[0] || null;
  }

  function findSendButton(actionable = false) {
    const area = unique('input-area-v2');
    if (!area) return null;
    const matches = [...area.querySelectorAll('button')].filter(b => isSendButton(b) && shown(b, actionable));
    return matches[0] || null;
  }

  function isGenerating() {
    if (findStopButton(false)) return true;
    const responses = [...document.querySelectorAll('model-response')].filter(n => n.isConnected);
    const last = responses[responses.length - 1];
    return !!(last && last.querySelector('[aria-busy="true"]'));
  }

  function pendingCards() {
    return [...document.querySelectorAll(CARD)].filter(card => {
      if (!shown(card)) return false;
      return [...card.querySelectorAll(ALLOW)].filter(b => b.closest(CARD) === card &&
        shown(b, true) && /^(Allow|允许)$/i.test((b.innerText || '').trim())).length === 1;
    });
  }

  function hasPendingCards() {
    return pendingCards().length > 0;
  }

  function clearEditor(editor) {
    if (!editor) return;
    try { editor.focus?.(); } catch (_) {}
    let cleared = false;
    if (typeof document.execCommand === 'function' && typeof window.getSelection === 'function' &&
        typeof document.createRange === 'function') {
      try {
        const range = document.createRange();
        range.selectNodeContents(editor);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        cleared = document.execCommand('delete', false);
      } catch (_) {}
    }
    if (!cleared || readEditorText(editor) !== '') {
      editor.textContent = '';
      if (typeof editor.innerText === 'string') editor.innerText = '';
    }
    try {
      const evt = typeof InputEvent === 'function'
        ? new InputEvent('input', {bubbles: true, inputType: 'deleteContentBackward', data: null})
        : new Event('input', {bubbles: true});
      editor.dispatchEvent(evt);
    } catch (_) {}
  }

  function writeEditorText(editor, text) {
    if (!editor) return false;
    clearEditor(editor);
    try { editor.focus?.(); } catch (_) {}
    let inserted = false;
    if (typeof document.execCommand === 'function') {
      try {
        inserted = document.execCommand('insertText', false, text);
      } catch (_) {}
    }
    if (!inserted || readEditorText(editor) !== text.trim()) {
      editor.textContent = text;
      if (typeof editor.innerText === 'string') editor.innerText = text;
      try {
        const evt = typeof InputEvent === 'function'
          ? new InputEvent('input', {bubbles: true, inputType: 'insertText', data: text})
          : new Event('input', {bubbles: true});
        editor.dispatchEvent(evt);
      } catch (_) {}
    }
    return readEditorText(editor) === text.trim();
  }

  function showNotice(text, durationMs = 3200) {
    noticeText = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      noticeText = '';
      render();
    }, durationMs);
    render();
  }

  function enqueueText(text, {front = false} = {}) {
    const clean = (text || '').trim();
    if (!clean) return null;
    const key = syncRouteMigration();
    const entry = getEntry(key, true);
    const item = {id: nextId++, text: clean, createdAt: Date.now()};
    if (front) entry.items.unshift(item);
    else entry.items.push(item);
    entry.settleSince = 0;
    render();
    return item;
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function waitUntil(predicate, timeoutMs, stepMs = 100) {
    const deadline = Date.now() + timeoutMs;
    while (!disposed) {
      const res = predicate();
      if (res) return res;
      if (Date.now() >= deadline) return null;
      await sleep(stepMs);
    }
    return null;
  }

  async function dispatchItem(targetKey, itemId, {interrupt = false} = {}) {
    if (disposed || dispatching) return false;
    const entry = getEntry(targetKey);
    if (!entry) return false;
    const idx = entry.items.findIndex(it => it.id === itemId);
    if (idx < 0) return false;
    const item = entry.items[idx];

    dispatching = true;
    render();
    try {
      if (interrupt && isGenerating()) {
        const stopBtn = findStopButton(true);
        if (stopBtn) {
          stopBtn.click();
          const stopped = await waitUntil(() => !isGenerating(), STOP_WAIT_MS, 100);
          if (!stopped) {
            entry.paused = true;
            entry.pauseReason = '停止当前任务超时，已保留消息并暂停';
            return false;
          }
        }
      }

      if (disposed || syncRouteMigration() !== targetKey) return false;
      if (!interrupt && (isGenerating() || hasPendingCards())) {
        entry.settleSince = 0;
        return false;
      }

      const editor = findEditor();
      if (!editor) {
        entry.paused = true;
        entry.pauseReason = '未找到输入框，队列已暂停';
        return false;
      }
      if (!interrupt && readEditorText(editor)) {
        entry.settleSince = 0;
        return false;
      }

      if (!writeEditorText(editor, item.text)) {
        entry.paused = true;
        entry.pauseReason = '写入输入框失败，队列已暂停';
        return false;
      }

      await sleep(SEND_READY_MS);
      const sendBtn = await waitUntil(() => findSendButton(true), SEND_READY_TIMEOUT_MS, 80);
      if (!sendBtn || disposed || syncRouteMigration() !== targetKey) {
        entry.paused = true;
        entry.pauseReason = '发送按钮未就绪，已暂停，可手动重试';
        return false;
      }

      sendBtn.click();
      const confirmed = await waitUntil(() => {
        const ed = findEditor();
        return !ed || readEditorText(ed) === '' || isGenerating();
      }, DISPATCH_CONFIRM_MS, 120);

      if (!confirmed) {
        entry.paused = true;
        entry.pauseReason = '发送未确认，已保留消息并暂停';
        return false;
      }

      const removeIdx = entry.items.findIndex(it => it.id === item.id);
      if (removeIdx >= 0) entry.items.splice(removeIdx, 1);
      entry.settleSince = 0;
      entry.pauseReason = '';
      if (entry.items.length === 0) entry.paused = false;
      return true;
    } finally {
      dispatching = false;
      render();
    }
  }

  function computeState(entry) {
    if (!entry || entry.items.length === 0) return 'idle';
    if (dispatching) return 'dispatching';
    if (entry.paused) return 'paused';
    if (hasPendingCards()) return 'pending';
    if (isGenerating()) return 'waiting';
    const editor = findEditor();
    if (editor && readEditorText(editor)) return 'draft-blocked';
    return 'settling';
  }

  function tick() {
    if (disposed) return;
    const key = syncRouteMigration();
    const entry = getEntry(key);
    if (!entry || entry.items.length === 0) {
      render();
      return;
    }
    if (dispatching || entry.paused) {
      entry.settleSince = 0;
      render();
      return;
    }
    if (isGenerating() || hasPendingCards()) {
      entry.settleSince = 0;
      render();
      return;
    }
    const editor = findEditor();
    if (!editor || readEditorText(editor)) {
      entry.settleSince = 0;
      render();
      return;
    }
    const now = Date.now();
    if (!entry.settleSince) {
      entry.settleSince = now;
      render();
      return;
    }
    if (now - entry.settleSince >= SETTLE_MS) {
      dispatchItem(key, entry.items[0].id, {interrupt: false});
    } else {
      render();
    }
  }

  function onKeyDownCapture(event) {
    if (disposed || event.isTrusted !== true) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
    const editor = findEditor();
    if (!editor) return;
    const target = event.target;
    if (target !== editor && !editor.contains?.(target)) return;

    const key = syncRouteMigration();
    const entry = getEntry(key);
    const busy = isGenerating();
    const pending = hasPendingCards();
    const hasQueued = !!(entry && entry.items.length > 0);
    if (!busy && !pending && !hasQueued) return;

    const text = readEditorText(editor);
    if (!text) return;

    const steerShortcut = !!(event.ctrlKey || event.metaKey);
    if (hasAttachments(editor)) {
      if (!steerShortcut) {
        event.preventDefault();
        event.stopImmediatePropagation();
        showNotice('含附件消息暂不支持排队，请等待当前任务完成或按 Ctrl+Enter 立即发送');
      }
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    clearEditor(editor);

    if (steerShortcut) {
      const item = enqueueText(text, {front: true});
      if (item) dispatchItem(key, item.id, {interrupt: true});
    } else {
      enqueueText(text, {front: false});
    }
  }

  function onClickCapture(event) {
    if (disposed || event.isTrusted !== true) return;
    const target = event.target;
    if (!target) return;

    const href = target.closest?.('a[href]')?.getAttribute('href') || '';
    if (target.closest?.('.mavatar-footer-left') || /^\/u\/\d+(?:\/|$)/.test(href)) {
      const entry = getEntry(convKey());
      if (entry) entry.settleSince = 0;
      return;
    }

    const stopBtn = findStopButton(false);
    if (stopBtn && (target === stopBtn || stopBtn.contains?.(target))) {
      const entry = getEntry(convKey());
      if (entry && entry.items.length > 0) {
        entry.paused = true;
        entry.pauseReason = '已手动停止任务，队列自动暂停';
        entry.settleSince = 0;
        render();
      }
      return;
    }

    const sendBtn = findSendButton(false);
    if (sendBtn && (target === sendBtn || sendBtn.contains?.(target))) {
      const key = syncRouteMigration();
      const entry = getEntry(key);
      if (!isGenerating() && !hasPendingCards() && !(entry && entry.items.length > 0)) return;
      const editor = findEditor();
      const text = readEditorText(editor);
      if (!text) return;
      if (hasAttachments(editor)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        showNotice('含附件消息暂不支持排队，请等待当前任务完成');
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      clearEditor(editor);
      enqueueText(text, {front: false});
    }
  }

  function create(tag, parent, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (parent) parent.append(node);
    return node;
  }

  function attribute(node, name, value) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function hide(node, value) {
    if (node.hidden !== value) node.hidden = value;
  }

  function theme() {
    const source = document.querySelector('input-area-v2') || document.documentElement;
    const native = getComputedStyle(source).colorScheme;
    const dark = native === 'dark' || document.body?.classList.contains('dark-theme');
    const scheme = dark ? 'dark' : 'light';
    if (host && host.style.colorScheme !== scheme) host.style.colorScheme = scheme;
  }

  function place() {
    const area = unique('input-area-v2');
    if (area?.parentElement) {
      const wb = document.getElementById('gemini-ui-workbench-v1');
      const ref = (wb && wb.parentElement === area.parentElement) ? wb : area;
      if (host.parentElement !== area.parentElement || host.nextElementSibling !== ref) {
        area.parentElement.insertBefore(host, ref);
      }
    } else if (host.isConnected) {
      host.remove();
    }
    theme();
  }

  function onActionClick(event) {
    if (disposed || event.isTrusted !== true || !host?.isConnected) return;
    const btn = event.target?.closest?.('button[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const key = syncRouteMigration();
    const entry = getEntry(key);
    if (!entry) return;

    if (action === 'toggle-pause') {
      entry.paused = !entry.paused;
      if (!entry.paused) entry.pauseReason = '';
      entry.settleSince = 0;
      render();
      return;
    }
    if (action === 'clear') {
      entry.items.length = 0;
      entry.paused = false;
      entry.pauseReason = '';
      entry.settleSince = 0;
      render();
      return;
    }

    const itemId = Number(btn.getAttribute('data-id'));
    const idx = entry.items.findIndex(it => it.id === itemId);
    if (idx < 0) return;

    if (action === 'remove') {
      entry.items.splice(idx, 1);
      if (entry.items.length === 0) { entry.paused = false; entry.pauseReason = ''; }
      render();
    } else if (action === 'top') {
      if (idx > 0) {
        const [item] = entry.items.splice(idx, 1);
        entry.items.unshift(item);
        render();
      }
    } else if (action === 'edit') {
      const editor = findEditor();
      if (!editor) return;
      if (readEditorText(editor)) {
        showNotice('输入框已有草稿，请先清空后再退回编辑');
        return;
      }
      const [item] = entry.items.splice(idx, 1);
      writeEditorText(editor, item.text);
      if (entry.items.length === 0) { entry.paused = false; entry.pauseReason = ''; }
      render();
    } else if (action === 'steer') {
      dispatchItem(key, itemId, {interrupt: true});
    }
  }

  function buildUI() {
    host = document.createElement('div');
    host.id = 'gemini-steer-queue-v1';
    host.style.cssText = 'display:block;width:100%;max-width:100%;min-width:0;box-sizing:border-box;pointer-events:auto;';
    attribute(host, 'data-version', VERSION);
    attribute(host, 'data-visible', 'false');
    attribute(host, 'data-state', 'idle');

    const shadow = host.attachShadow({mode: 'closed'});
    create('style', shadow, CSS);
    const slot = create('div', shadow); slot.className = 'slot';
    const tray = create('div', slot); tray.className = 'tray';
    tray.setAttribute('role', 'region'); tray.setAttribute('aria-label', '待发送消息队列');

    const notice = create('div', tray); notice.className = 'notice'; notice.hidden = true;

    const head = create('div', tray); head.className = 'head';
    const headLeft = create('div', head); headLeft.className = 'head-left';
    const dot = create('span', headLeft); dot.className = 'dot'; dot.setAttribute('aria-hidden', 'true');
    const title = create('span', headLeft); title.className = 'title';
    const status = create('span', headLeft); status.className = 'status';

    const headActions = create('div', head); headActions.className = 'head-actions';
    const pauseBtn = create('button', headActions, '暂停');
    pauseBtn.type = 'button'; pauseBtn.setAttribute('data-action', 'toggle-pause');
    const clearBtn = create('button', headActions, '清空');
    clearBtn.type = 'button'; clearBtn.setAttribute('data-action', 'clear');

    const list = create('div', tray); list.className = 'list';
    const foot = create('div', tray); foot.className = 'foot';
    create('span', foot, 'Enter 继续排队 · Ctrl+Enter 立即纠偏');

    const live = create('span', shadow); live.className = 'sr-only';
    live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');

    tray.addEventListener('click', onActionClick);
    ui = {slot, tray, notice, head, dot, title, status, pauseBtn, clearBtn, list, foot, live};
  }

  function statusLabel(state, entry) {
    if (state === 'dispatching') return '正在发送…';
    if (state === 'paused') return entry.pauseReason || '已暂停';
    if (state === 'pending') return '等待确认卡片处理';
    if (state === 'waiting') return '等待当前任务完成';
    if (state === 'draft-blocked') return '输入框有草稿，清空后继续';
    if (state === 'settling') return '即将自动发送…';
    return '';
  }

  function render() {
    if (disposed || !host) return;
    place();
    const key = syncRouteMigration();
    const entry = getEntry(key);
    const items = entry ? entry.items : [];
    const state = computeState(entry);
    const visible = items.length > 0 || !!noticeText;

    attribute(host, 'data-visible', visible ? 'true' : 'false');
    attribute(host, 'data-count', String(items.length));
    attribute(host, 'data-state', state);
    hide(ui.slot, !visible);

    hide(ui.notice, !noticeText);
    setText(ui.notice, noticeText);

    const hasItems = items.length > 0;
    hide(ui.head, !hasItems);
    hide(ui.list, !hasItems);
    hide(ui.foot, !hasItems);

    if (!hasItems) return;

    setText(ui.title, `排队中 · ${items.length} 条`);
    setText(ui.status, statusLabel(state, entry));
    setText(ui.pauseBtn, entry.paused ? '继续' : '暂停');
    attribute(ui.pauseBtn, 'aria-label', entry.paused ? '继续自动发送队列' : '暂停自动发送队列');

    const sig = items.map(it => `${it.id}:${it.text}`).join('\u0001');
    if (ui.list._sig !== sig) {
      ui.list._sig = sig;
      while (ui.list.firstChild) ui.list.firstChild.remove();
      items.forEach((item, index) => {
        const row = create('div', ui.list); row.className = 'row';
        row.setAttribute('data-item-id', String(item.id));
        const idxEl = create('span', row, `#${index + 1}`); idxEl.className = 'idx';
        const txt = create('span', row, item.text); txt.className = 'text'; txt.title = item.text;
        const actions = create('span', row); actions.className = 'row-actions';

        const steer = create('button', actions, '⚡');
        steer.type = 'button'; steer.className = 'icon-btn steer-btn';
        steer.setAttribute('data-action', 'steer'); steer.setAttribute('data-id', String(item.id));
        steer.setAttribute('aria-label', '立即打断当前任务并发送'); steer.title = '立即纠偏 (Steer)：停止当前任务并立即发送';

        if (index > 0) {
          const top = create('button', actions, '↑');
          top.type = 'button'; top.className = 'icon-btn';
          top.setAttribute('data-action', 'top'); top.setAttribute('data-id', String(item.id));
          top.setAttribute('aria-label', '移到队首'); top.title = '移到队首';
        }

        const edit = create('button', actions, '✎');
        edit.type = 'button'; edit.className = 'icon-btn';
        edit.setAttribute('data-action', 'edit'); edit.setAttribute('data-id', String(item.id));
        edit.setAttribute('aria-label', '退回输入框编辑'); edit.title = '退回输入框编辑';

        const rem = create('button', actions, '×');
        rem.type = 'button'; rem.className = 'icon-btn';
        rem.setAttribute('data-action', 'remove'); rem.setAttribute('data-id', String(item.id));
        rem.setAttribute('aria-label', '移除'); rem.title = '移除';
      });
    }
    setText(ui.live, `${items.length} 条消息排队中，${statusLabel(state, entry)}`);
  }

  function scheduleRender() {
    if (disposed || renderTimer !== null) return;
    renderTimer = setTimeout(() => { renderTimer = null; render(); }, 100);
  }

  function mount() {
    if (disposed || host) return;
    lastConvKey = convKey();
    buildUI();
    render();
    window.addEventListener('keydown', onKeyDownCapture, true);
    window.addEventListener('click', onClickCapture, true);
    observer = new MutationObserver(records => {
      if (records.some(r => r.target !== host && !host.contains(r.target))) scheduleRender();
    });
    observer.observe(document.documentElement, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['class', 'disabled', 'aria-disabled', 'aria-hidden', 'inert', 'hidden', 'style']
    });
    interval = setInterval(tick, POLL_MS);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    clearInterval(interval);
    clearTimeout(renderTimer);
    clearTimeout(noticeTimer);
    window.removeEventListener('keydown', onKeyDownCapture, true);
    window.removeEventListener('click', onClickCapture, true);
    document.removeEventListener('DOMContentLoaded', mount);
    host?.remove();
    queues.clear();
    if (window.__geminiSteerQueueV1 === api) delete window.__geminiSteerQueueV1;
  }

  api = Object.freeze({
    version: VERSION,
    dispose,
    get mounted() { return !!host?.isConnected; },
    get count() { return getEntry(convKey())?.items.length || 0; },
    get state() { return computeState(getEntry(convKey())); },
    get paused() { return !!getEntry(convKey())?.paused; },
    get items() { return (getEntry(convKey())?.items || []).map(it => it.text); }
  });
  window.__geminiSteerQueueV1 = api;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, {once: true});
  else mount();
})();
