'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'steer_queue.js'), 'utf8');

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.isTrusted = init.isTrusted ?? true;
    this.key = init.key ?? '';
    this.keyCode = init.keyCode ?? 0;
    this.shiftKey = !!init.shiftKey;
    this.ctrlKey = !!init.ctrlKey;
    this.metaKey = !!init.metaKey;
    this.altKey = !!init.altKey;
    this.isComposing = !!init.isComposing;
    this.bubbles = init.bubbles ?? true;
    this.target = init.target ?? null;
    this.defaultPrevented = false;
    this.immediateStopped = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopImmediatePropagation() { this.immediateStopped = true; }
}

class FakeClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  _syncFromAttr(val) {
    this.set = new Set(String(val || '').trim().split(/\s+/).filter(Boolean));
  }
  _syncToAttr() {
    const str = [...this.set].join(' ');
    if (str) this.el._attrs.set('class', str);
    else this.el._attrs.delete('class');
  }
  add(...names) { names.forEach(n => n && this.set.add(n)); this._syncToAttr(); }
  remove(...names) { names.forEach(n => this.set.delete(n)); this._syncToAttr(); }
  contains(name) { return this.set.has(name); }
}

function splitTop(sel, sep) {
  const out = [];
  let cur = '', depth = 0, quote = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    if (depth === 0 && ch === sep) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function matchCompound(el, sel) {
  if (!el || !sel) return false;
  let rest = sel.trim();
  const notMatches = [];
  rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner) => { notMatches.push(inner.trim()); return ''; });
  const isDisabledPseudo = rest.includes(':disabled');
  rest = rest.replace(/:disabled/g, '');
  if (isDisabledPseudo && !el.disabled) return false;

  const attrChecks = [];
  rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, k, v1, v2, v3) => {
    attrChecks.push([k.trim(), v1 ?? v2 ?? v3 ?? null]);
    return '';
  });

  const classes = [];
  rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, c) => { classes.push(c); return ''; });
  let id = null;
  rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, i) => { id = i; return ''; });
  const tag = rest.trim().toLowerCase();

  if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
  if (id && el.getAttribute('id') !== id) return false;
  for (const c of classes) if (!el.classList.contains(c)) return false;
  for (const [k, v] of attrChecks) {
    if (!el.hasAttribute(k)) return false;
    if (v !== null && el.getAttribute(k) !== v) return false;
  }
  for (const nm of notMatches) {
    if (matchCompound(el, nm)) return false;
  }
  return true;
}

function matchSelector(el, selector) {
  for (const part of splitTop(selector, ',')) {
    const tokens = part.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    if (!matchCompound(el, tokens[tokens.length - 1])) continue;
    let cur = el.parentElement;
    let ok = true;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchCompound(cur, tokens[i])) cur = cur.parentElement;
      if (!cur) { ok = false; break; }
      cur = cur.parentElement;
    }
    if (ok) return true;
  }
  return false;
}

class FakeElement {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this._attrs = new Map();
    this.classList = new FakeClassList(this);
    this.children = [];
    this.parentElement = null;
    this.shadowRoot = null;
    this.style = { cssText: '', colorScheme: '' };
    this._text = '';
    this.hidden = false;
    this.disabled = false;
    this.inert = false;
    this._listeners = new Map();
    this._box = { width: 100, height: 32 };
  }
  get id() { return this._attrs.get('id') || ''; }
  set id(v) { this.setAttribute('id', v); }
  get className() { return this._attrs.get('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map(c => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v ?? '');
    for (const c of this.children) c.parentElement = null;
    this.children = [];
  }
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
  get firstChild() { return this.children[0] || null; }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur._isShadowRoot) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  setAttribute(k, v) {
    const val = String(v);
    this._attrs.set(k, val);
    if (k === 'class') this.classList._syncFromAttr(val);
    if (k === 'disabled') this.disabled = true;
    if (k === 'hidden') this.hidden = true;
  }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  hasAttribute(k) { return this._attrs.has(k); }
  removeAttribute(k) {
    this._attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
    if (k === 'hidden') this.hidden = false;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.push(n);
    }
  }
  insertBefore(node, ref) {
    if (node.parentElement) node.remove();
    node.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx < 0) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  attachShadow() {
    const sr = new FakeElement('#shadow-root', this.ownerDocument);
    sr._isShadowRoot = true;
    sr.host = this;
    this.shadowRoot = sr;
    return sr;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  matches(sel) { return matchSelector(this, sel); }
  closest(sel) {
    let cur = this;
    while (cur && !cur._isShadowRoot) {
      if (matchSelector(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = node => {
      for (const c of node.children) {
        if (matchSelector(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getBoundingClientRect() { return { ...this._box }; }
  focus() {}
  addEventListener(type, fn, capture = false) {
    const key = `${type}:${!!capture}`;
    if (!this._listeners.has(key)) this._listeners.set(key, []);
    this._listeners.get(key).push(fn);
  }
  removeEventListener(type, fn, capture = false) {
    const key = `${type}:${!!capture}`;
    const arr = this._listeners.get(key);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  dispatchEvent(evt) {
    if (!evt.target) evt.target = this;
    const path = [];
    for (let cur = this; cur; cur = cur.parentElement) path.push(cur);
    path.reverse();
    // bubble
    for (let i = path.length - 1; i >= 0; i--) {
      const fns = path[i]._listeners.get(`${evt.type}:false`) || [];
      for (const fn of [...fns]) {
        fn(evt);
        if (evt.immediateStopped) return !evt.defaultPrevented;
      }
      if (!evt.bubbles) break;
    }
    return !evt.defaultPrevented;
  }
  click() {
    this.ownerDocument.clicks.push(this);
    if (typeof this.onclick === 'function') this.onclick();
    this.dispatchEvent(new FakeEvent('click', {isTrusted: false, target: this}));
  }
}

class FakeClock {
  constructor() { this.now = 1_700_000_000_000; this.nextId = 1; this.tasks = new Map(); }
  setTimeout(fn, ms = 0) {
    const id = this.nextId++;
    this.tasks.set(id, { id, fn, at: this.now + Math.max(0, ms), interval: null });
    return id;
  }
  setInterval(fn, ms = 0) {
    const id = this.nextId++;
    const step = Math.max(1, ms);
    this.tasks.set(id, { id, fn, at: this.now + step, interval: step });
    return id;
  }
  clear(id) { this.tasks.delete(id); }
  async advance(ms) {
    const target = this.now + ms;
    while (true) {
      let next = null;
      for (const t of this.tasks.values()) {
        if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
      }
      if (!next) break;
      this.now = next.at;
      if (next.interval != null) next.at += next.interval;
      else this.tasks.delete(next.id);
      next.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.now = target;
    await Promise.resolve();
  }
}

function makeHarness({ origin = 'https://gemini.google.com', pathname = '/app/conv1', topSelf = true } = {}) {
  const clock = new FakeClock();
  const winListeners = new Map();
  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    clicks: [],
    styles: new Map(),
    createElement(tag) { return new FakeElement(tag, doc); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    getElementById(id) { return doc.documentElement.querySelector('#' + id); },
    addEventListener(type, fn, cap = false) {
      const k = `${type}:${!!cap}`;
      if (!docListeners.has(k)) docListeners.set(k, []);
      docListeners.get(k).push(fn);
    },
    removeEventListener(type, fn, cap = false) {
      const k = `${type}:${!!cap}`;
      const arr = docListeners.get(k);
      if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); }
    }
  };
  doc.documentElement = new FakeElement('html', doc);
  doc.body = new FakeElement('body', doc);
  doc.documentElement.append(doc.body);

  const location = { origin, pathname, search: '' };
  const windowObj = {
    location,
    document: doc,
    addEventListener(type, fn, cap = false) {
      const k = `${type}:${!!cap}`;
      if (!winListeners.has(k)) winListeners.set(k, []);
      winListeners.get(k).push(fn);
    },
    removeEventListener(type, fn, cap = false) {
      const k = `${type}:${!!cap}`;
      const arr = winListeners.get(k);
      if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); }
    },
    dispatchWindowCapture(evt) {
      const fns = winListeners.get(`${evt.type}:true`) || [];
      for (const fn of [...fns]) {
        fn(evt);
        if (evt.immediateStopped) break;
      }
      return evt;
    }
  };
  windowObj.window = windowObj;
  windowObj.top = topSelf ? windowObj : {};

  // Build Gemini shell
  const container = doc.createElement('input-container');
  const area = doc.createElement('input-area-v2');
  const rich = doc.createElement('rich-textarea');
  const editor = doc.createElement('div');
  editor.className = 'ql-editor';
  editor.setAttribute('role', 'textbox');
  rich.append(editor);
  area.append(rich);

  const sendWrap = doc.createElement('div');
  sendWrap.className = 'send-button gem-button';
  const sendBtn = doc.createElement('button');
  sendBtn.setAttribute('aria-label', 'Send message');
  sendWrap.append(sendBtn);
  area.append(sendWrap);

  container.append(area);
  doc.body.append(container);

  let sendBehavior = 'normal'; // 'normal' | 'stuck'
  sendBtn.onclick = () => {
    if (sendBehavior === 'normal') {
      editor.textContent = '';
      setBusy(true);
    }
  };

  function setBusy(busy) {
    if (busy) {
      sendWrap.classList.add('stop');
      sendBtn.setAttribute('aria-label', 'Stop response');
      sendBtn.onclick = () => { setBusy(false); };
    } else {
      sendWrap.classList.remove('stop');
      sendBtn.setAttribute('aria-label', 'Send message');
      sendBtn.onclick = () => {
        if (sendBehavior === 'normal') {
          editor.textContent = '';
          setBusy(true);
        }
      };
    }
  }

  function addPendingCard() {
    const card = doc.createElement('remy-confirmation-card-v2');
    const gb = doc.createElement('gem-button');
    gb.className = 'primary-button';
    const btn = doc.createElement('button');
    btn.textContent = 'Allow';
    gb.append(btn);
    card.append(gb);
    doc.body.append(card);
    return card;
  }

  const context = vm.createContext({
    window: windowObj,
    document: doc,
    location,
    Date: class extends Date { static now() { return clock.now; } },
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: id => clock.clear(id),
    setInterval: (fn, ms) => clock.setInterval(fn, ms),
    clearInterval: id => clock.clear(id),
    Event: FakeEvent,
    InputEvent: FakeEvent,
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle(node) {
      return Object.assign({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', colorScheme: 'light' }, doc.styles.get(node) || {});
    },
    console
  });

  return {
    clock, doc, windowObj, location, area, editor, sendWrap, sendBtn,
    setBusy, addPendingCard,
    setSendBehavior(b) { sendBehavior = b; },
    setRoute(p) { location.pathname = p; },
    load() { vm.runInContext(source, context); },
    get api() { return windowObj.__geminiSteerQueueV1; },
    get host() { return doc.querySelector('#gemini-steer-queue-v1'); },
    get root() { return doc.querySelector('#gemini-steer-queue-v1')?.shadowRoot || null; }
  };
}

test('origin & top-frame guard and idempotent dispose', async () => {
  const wrongOrigin = makeHarness({ origin: 'https://example.com' });
  wrongOrigin.load();
  assert.equal(wrongOrigin.api, undefined);

  const iframe = makeHarness({ topSelf: false });
  iframe.load();
  assert.equal(iframe.api, undefined);

  const h = makeHarness();
  h.load();
  assert.equal(h.api.version, '1.0.2');
  assert.equal(h.api.mounted, true);
  assert.equal(h.host.getAttribute('data-visible'), 'false');
  assert.match(h.root.querySelector('style').textContent, /height:0!important/);
  h.api.dispose();
  assert.equal(h.api, undefined);
  assert.equal(h.host, null);
});

test('idle Enter passes through; busy Enter queues without interrupting', async () => {
  const h = makeHarness();
  h.load();

  // Idle pass-through
  h.editor.textContent = 'hello idle';
  const e1 = h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));
  assert.equal(e1.defaultPrevented, false);
  assert.equal(h.api.count, 0);

  // Busy -> Enter queues
  h.setBusy(true);
  h.editor.textContent = 'follow up 1';
  const e2 = h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));
  assert.equal(e2.defaultPrevented, true);
  assert.equal(e2.immediateStopped, true);
  assert.equal(h.editor.textContent, '');
  assert.deepEqual([...h.api.items], ['follow up 1']);
  assert.equal(h.host.getAttribute('data-visible'), 'true');
  assert.equal(h.api.state, 'waiting');

  // Shift+Enter, IME composing, untrusted Enter are ignored
  h.editor.textContent = 'draft';
  assert.equal(h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', shiftKey: true, target: h.editor, isTrusted: true })).defaultPrevented, false);
  assert.equal(h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', isComposing: true, target: h.editor, isTrusted: true })).defaultPrevented, false);
  assert.equal(h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: false })).defaultPrevented, false);
  assert.deepEqual([...h.api.items], ['follow up 1']);
});

test('settle debounce, pending card gate, and FIFO auto-dispatch', async () => {
  const h = makeHarness();
  h.load();
  h.setBusy(true);

  h.editor.textContent = 'first queued';
  h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));
  h.editor.textContent = 'second queued';
  h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));
  assert.deepEqual([...h.api.items], ['first queued', 'second queued']);

  // Stop disappears briefly then flickers back -> must NOT dispatch
  h.setBusy(false);
  await h.clock.advance(1000);
  assert.deepEqual([...h.api.items], ['first queued', 'second queued']);
  h.setBusy(true);
  await h.clock.advance(1000);
  assert.deepEqual([...h.api.items], ['first queued', 'second queued']);

  // Stop disappears, but pending confirmation card exists -> must NOT dispatch
  const card = h.addPendingCard();
  h.setBusy(false);
  await h.clock.advance(3000);
  assert.equal(h.api.state, 'pending');
  assert.deepEqual([...h.api.items], ['first queued', 'second queued']);

  // Card resolved -> after 1800ms settle, item 1 dispatches!
  card.remove();
  await h.clock.advance(2500);
  assert.deepEqual([...h.api.items], ['second queued']);
  // Simulated sendBtn sets busy=true; now finish turn 1 -> item 2 dispatches!
  h.setBusy(false);
  await h.clock.advance(2500);
  assert.deepEqual([...h.api.items], []);
  assert.equal(h.host.getAttribute('data-visible'), 'false');
});

test('draft protection blocks auto-dispatch without overwriting user input', async () => {
  const h = makeHarness();
  h.load();
  h.setBusy(true);

  h.editor.textContent = 'queued msg';
  h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));

  h.editor.textContent = 'user typing draft';
  h.setBusy(false);
  await h.clock.advance(3000);
  assert.equal(h.api.state, 'draft-blocked');
  assert.equal(h.editor.textContent, 'user typing draft');
  assert.deepEqual([...h.api.items], ['queued msg']);

  // Clearing draft allows dispatch
  h.editor.textContent = '';
  await h.clock.advance(2500);
  assert.deepEqual([...h.api.items], []);
});

test('manual Stop click auto-pauses queue; unconfirmed send pauses without losing message', async () => {
  const h = makeHarness();
  h.load();
  h.setBusy(true);

  h.editor.textContent = 'keep safe';
  h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));

  // User manually clicks Stop button
  h.windowObj.dispatchWindowCapture(new FakeEvent('click', { target: h.sendBtn, isTrusted: true }));
  h.setBusy(false);
  await h.clock.advance(3000);
  assert.equal(h.api.paused, true);
  assert.deepEqual([...h.api.items], ['keep safe']);

  // Resume, but simulate send stuck (unconfirmed)
  h.setSendBehavior('stuck');
  const pauseBtn = h.root.querySelector('[data-action="toggle-pause"]');
  pauseBtn.dispatchEvent(new FakeEvent('click', { isTrusted: true, target: pauseBtn }));
  assert.equal(h.api.paused, false);
  await h.clock.advance(6000);
  assert.equal(h.api.paused, true);
  assert.deepEqual([...h.api.items], ['keep safe']);
});

test('Ctrl+Enter and Steer button interrupt running task and send immediately', async () => {
  const h = makeHarness();
  h.load();
  h.setBusy(true);

  h.editor.textContent = 'normal queued';
  h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));

  // Ctrl+Enter steers immediately ahead of normal queued item
  h.editor.textContent = 'urgent steer';
  const e = h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', ctrlKey: true, target: h.editor, isTrusted: true }));
  assert.equal(e.defaultPrevented, true);
  await h.clock.advance(1000);
  // urgent steer dispatched & removed, normal queued remains waiting
  assert.deepEqual([...h.api.items], ['normal queued']);
});

test('UI actions (top, edit, remove, clear) require trusted events', async () => {
  const h = makeHarness();
  h.load();
  h.setBusy(true);

  for (const msg of ['A', 'B', 'C']) {
    h.editor.textContent = msg;
    h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));
  }
  assert.deepEqual([...h.api.items], ['A', 'B', 'C']);

  // Untrusted clear is ignored
  const clearBtn = h.root.querySelector('[data-action="clear"]');
  clearBtn.dispatchEvent(new FakeEvent('click', { isTrusted: false, target: clearBtn }));
  assert.deepEqual([...h.api.items], ['A', 'B', 'C']);

  // Move C to top
  const topBtns = h.root.querySelectorAll('[data-action="top"]');
  const moveC = topBtns[topBtns.length - 1];
  moveC.dispatchEvent(new FakeEvent('click', { isTrusted: true, target: moveC }));
  assert.deepEqual([...h.api.items], ['C', 'A', 'B']);

  // Edit C back into editor
  const editFirst = h.root.querySelector('[data-action="edit"]');
  editFirst.dispatchEvent(new FakeEvent('click', { isTrusted: true, target: editFirst }));
  assert.equal(h.editor.textContent, 'C');
  assert.deepEqual([...h.api.items], ['A', 'B']);

  // Clear
  clearBtn.dispatchEvent(new FakeEvent('click', { isTrusted: true, target: clearBtn }));
  assert.deepEqual([...h.api.items], []);
});

test('attachments fail-closed; conversation isolation & /app -> /app/<id> migration', async () => {
  const h = makeHarness({ pathname: '/app' });
  h.load();
  h.setBusy(true);

  // Attachment present -> plain Enter blocked with notice, not enqueued
  const preview = h.doc.createElement('file-preview');
  h.area.append(preview);
  h.editor.textContent = 'with file';
  const e = h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));
  assert.equal(e.defaultPrevented, true);
  assert.equal(h.api.count, 0);
  assert.equal(h.host.getAttribute('data-visible'), 'true');
  preview.remove();

  // Enqueue on /app, then migrate to /app/new999
  h.editor.textContent = 'after turn 1';
  h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));
  assert.deepEqual([...h.api.items], ['after turn 1']);
  h.setRoute('/app/new999');
  await h.clock.advance(400);
  assert.deepEqual([...h.api.items], ['after turn 1']);

  // Switch to another conversation -> isolated
  h.setRoute('/app/other777');
  await h.clock.advance(400);
  assert.deepEqual([...h.api.items], []);
  h.setRoute('/app/new999');
  await h.clock.advance(400);
  assert.deepEqual([...h.api.items], ['after turn 1']);
});

test('security red lines: no fetch, no storage writes, no cookie/credential reads', () => {
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.doesNotMatch(source, /localStorage|sessionStorage|document\.cookie/);
  assert.doesNotMatch(source, /XMLHttpRequest|sendBeacon/);
});

test('queues even when typing swaps Stop button to Send while model-response aria-busy is true', async () => {
  const h = makeHarness();
  h.load();
  // Simulate Gemini swapping Stop->Send as soon as user types, while model-response stays aria-busy="true"
  const resp = h.doc.createElement('model-response');
  const ann = h.doc.createElement('div');
  ann.className = 'model-response-label-announcer';
  ann.setAttribute('aria-busy', 'true');
  resp.append(ann);
  h.doc.body.append(resp);
  h.setBusy(false); // Stop button is replaced by Send button while typing

  h.editor.textContent = 'follow up while typing';
  const e = h.windowObj.dispatchWindowCapture(new FakeEvent('keydown', { key: 'Enter', target: h.editor, isTrusted: true }));
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual([...h.api.items], ['follow up while typing']);
  assert.equal(h.api.state, 'waiting');

  // When model-response finishes (aria-busy="false"), settle and dispatch
  ann.setAttribute('aria-busy', 'false');
  await h.clock.advance(2500);
  assert.deepEqual([...h.api.items], []);
});

test('coexists stably above #gemini-ui-workbench-v1 without DOM ping-pong', async () => {
  const h = makeHarness();
  const wb = h.doc.createElement('div');
  wb.id = 'gemini-ui-workbench-v1';
  h.area.parentElement.insertBefore(wb, h.area);
  h.load();
  // Order must be: steerQueue -> workbench -> input-area-v2
  assert.equal(h.host.nextElementSibling, wb);
  assert.equal(wb.nextElementSibling, h.area);
  await h.clock.advance(1000);
  assert.equal(h.host.nextElementSibling, wb);
  assert.equal(wb.nextElementSibling, h.area);
});
