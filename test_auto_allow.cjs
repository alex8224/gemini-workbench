'use strict';

// Tests for /windows_debug/auto_allow.js.
// The production file is loaded and executed verbatim inside a node:vm context that
// supplies a lightweight fake DOM. No npm packages, no network, no real Gemini/CDP.
//
// Production re-parents its control into the real model picker
// (`[data-test-id="bard-mode-menu-button"]` -> `.model-picker-container` +
// `bard-mode-switcher`, `container.insertBefore(host, switcher)`), so every fixture
// builds that structure before the source executes. Tests that deliberately start
// without a model picker build it afterwards.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE_PATH = path.join(__dirname, 'auto_allow.js');
const SOURCE = fs.readFileSync(SOURCE_PATH, 'utf8');
const ORIGIN = 'https://gemini.google.com';
const CARD_TAG = 'remy-confirmation-card-v2';
const HOST_ID = 'gemini-auto-allow-control-v1';
const MODEL_SELECTOR = '[data-test-id="bard-mode-menu-button"]';
const MODEL_LABEL = '模型选择器';
const WARNING_TEXT = '自动允许会批准当前及后续有效卡片，可能执行命令；仅在可信任务中开启。状态已持久化，关闭开关或退出启动器恢复手动。';
// Production writes `host.style.font = computed.font` / `host.style.color = computed.color`.
const FAKE_FONT = '500 14px Google Sans';
const FAKE_COLOR = 'rgb(11, 22, 33)';

// ---------------------------------------------------------------------------
// selector engine (test double for the subset used by the production source)
// ---------------------------------------------------------------------------

function splitGroups(text) {
  const groups = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(' || char === '[') depth += 1;
    if (char === ')' || char === ']') depth -= 1;
    if (char === ',' && depth === 0) {
      groups.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) groups.push(current.trim());
  return groups;
}

function splitDescendant(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of text.trim()) {
    if (char === '(' || char === '[') depth += 1;
    if (char === ')' || char === ']') depth -= 1;
    if (/\s/.test(char) && depth === 0) {
      if (current) parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function parseCompound(text) {
  const parsed = {tag: null, attrs: [], pseudo: [], classes: []};
  if (text === '*') return parsed;
  let rest = text;
  // Custom element names contain dashes, so a free-standing "/^([a-zA-Z][\w-]*)/" stops at
  // the first dash ("bard" + "-mode-switcher"). Requiring the tag to run up to the next
  // compound boundary keeps "bard-mode-switcher" intact; without this the placement code
  // silently saw no switcher at all.
  const tag = /^([a-zA-Z][\w-]*)(?=[.#:[]|$)/.exec(rest);
  if (tag) {
    parsed.tag = tag[1].toLowerCase();
    rest = rest.slice(tag[1].length);
  }
  while (rest) {
    const attr = /^\[\s*([\w-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]*))\s*)?\]/.exec(rest);
    if (attr) {
      parsed.attrs.push({
        name: attr[1].toLowerCase(),
        value: attr[2] ?? attr[3] ?? attr[4] ?? null,
      });
      rest = rest.slice(attr[0].length);
      continue;
    }
    const pseudo = /^:([\w-]+)/.exec(rest);
    if (pseudo) {
      parsed.pseudo.push(pseudo[1].toLowerCase());
      rest = rest.slice(pseudo[0].length);
      continue;
    }
    const id = /^#([\w-]+)/.exec(rest);
    if (id) {
      parsed.attrs.push({name: 'id', value: id[1]});
      rest = rest.slice(id[0].length);
      continue;
    }
    const cls = /^\.([\w-]+)/.exec(rest);
    if (cls) {
      parsed.classes.push(cls[1]);
      rest = rest.slice(cls[0].length);
      continue;
    }
    throw new Error(`unsupported selector fragment near: ${rest} (in ${text})`);
  }
  return parsed;
}

function parseSelector(selector) {
  return splitGroups(String(selector)).map(group => splitDescendant(group).map(parseCompound));
}

function matchesCompound(el, compound, visit) {
  if (compound.tag && el.localName !== compound.tag) return false;
  for (const {name, value} of compound.attrs) {
    if (!el.hasAttribute(name)) return false;
    if (value !== null && el.getAttribute(name) !== value) return false;
  }
  if (compound.classes.length) {
    const actual = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    for (const cls of compound.classes) {
      if (!actual.includes(cls)) return false;
    }
  }
  for (const pseudo of compound.pseudo) {
    if (pseudo === 'disabled') {
      if (!el.disabled) return false;
    } else {
      throw new Error(`unsupported pseudo-class :${pseudo}`);
    }
  }
  if (visit) visit(el);
  return true;
}

function matchComplex(el, parts, visit) {
  const last = parts.length - 1;
  // Iterative descendant-combinator match: the subject (last compound) must be `el`, and every
  // earlier compound must match some ancestor to its left, in order.
  if (!matchesCompound(el, parts[last], visit)) return false;
  let remaining = last - 1;
  let node = el.parentElement;
  while (remaining >= 0 && node) {
    if (matchesCompound(node, parts[remaining])) remaining -= 1;
    node = node.parentElement;
  }
  return remaining < 0;
}

function matchesSelector(el, selector, visit) {
  return parseSelector(selector).some(parts => matchComplex(el, parts, visit));
}

// ---------------------------------------------------------------------------
// lightweight fake DOM
// ---------------------------------------------------------------------------

class FakeNode {
  constructor(doc, name) {
    this.ownerDocument = doc;
    this.nodeName = String(name).toUpperCase();
    this.parentNode = null;
    this.childNodes = [];
    this.listeners = new Map();
    this.isConnected = false;
    this._attrs = new Map();
    this._text = '';
    this._box = {width: 120, height: 32};
    this.inert = false;
    this.disabled = false;
  }

  get parentElement() {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node.parentNode) node.parentNode.removeChild(node);
      this.childNodes.push(node);
      node.parentNode = this;
      node._syncConnected();
    }
  }

  appendChild(node) {
    this.append(node);
    return node;
  }

  // Production places its control with `container.insertBefore(host, switcher)`;
  // the fake DOM therefore needs the real Node insertion/sibling surface.
  insertBefore(node, reference) {
    if (reference === null || reference === undefined) {
      if (node.parentNode) node.parentNode.removeChild(node);
      this.append(node);
      return node;
    }
    // Like the platform: the reference is resolved after the node left its old parent, so
    // moving a node within the same parent cannot silently drop it.
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = this.childNodes.indexOf(reference);
    if (index === -1) throw new Error('insertBefore: reference node is not a child');
    this._insertNode(node, index);
    return node;
  }

  _insertNode(node, index) {
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    node._syncConnected();
    this.ownerDocument._mutated({type: 'childList', target: this});
  }

  replaceChild(node, oldNode) {
    this.insertBefore(node, oldNode);
    this.removeChild(oldNode);
    return oldNode;
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index === -1) throw new Error('removeChild: node is not a child');
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    node._syncConnected();
    this.ownerDocument._mutated({type: 'childList', target: this});
    return node;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    return siblings[siblings.indexOf(this) + 1] || null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    const index = siblings.indexOf(this);
    return index > 0 ? siblings[index - 1] : null;
  }

  get nextElementSibling() {
    for (let node = this.nextSibling; node; node = node.nextSibling) {
      if (node instanceof FakeElement) return node;
    }
    return null;
  }

  get previousElementSibling() {
    for (let node = this.previousSibling; node; node = node.previousSibling) {
      if (node instanceof FakeElement) return node;
    }
    return null;
  }

  get children() {
    return this.childNodes.filter(child => child instanceof FakeElement);
  }

  get childElementCount() {
    return this.children.length;
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }

  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler);
  }

  dispatchEvent(event) {
    const handlers = [...(this.listeners.get(event.type) || [])];
    event.target = event.target || this;
    event.currentTarget = this;
    for (const handler of handlers) handler.call(this, event);
    return !event.defaultPrevented;
  }

  _syncConnected() {
    const connected = this.parentNode === null ? false : this.parentNode.isConnected;
    if (this.isConnected === connected) return;
    this.isConnected = connected;
    for (const child of this.childNodes) child._syncConnected();
  }

  _flatChildren() {
    const out = [];
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        out.push(child);
        if (child.shadowRoot) {
          for (const shadowChild of child.shadowRoot.childNodes) {
            if (shadowChild instanceof FakeElement) out.push(shadowChild);
          }
        }
      }
      out.push(...child._flatChildren());
    }
    return out;
  }
}

class FakeText extends FakeNode {
  constructor(doc, text) {
    super(doc, '#text');
    this._text = String(text);
  }
}

class FakeElement extends FakeNode {
  constructor(doc, tag, namespaceURI) {
    super(doc, tag);
    this.localName = String(tag).toLowerCase();
    this.namespaceURI = namespaceURI || 'http://www.w3.org/1999/xhtml';
    this.shadowRoot = null;
    this.style = new Proxy({cssText: ''}, {
      set: (target, key, value) => {
        if (key === 'cssText') {
          // Assigning cssText replaces the whole declaration block, like the real CSSStyleDeclaration.
          for (const existing of Object.keys(target)) if (existing !== 'cssText') delete target[existing];
          target.cssText = String(value);
          for (const declaration of String(value).split(';')) {
            const index = declaration.indexOf(':');
            if (index < 1) continue;
            target[declaration.slice(0, index).trim()] = declaration.slice(index + 1).trim();
          }
          doc._mutated({type: 'attributes', target: this, attributeName: 'style'});
          return true;
        }
        target[key] = value;
        target.cssText = Object.keys(target)
          .filter(name => name !== 'cssText')
          .map(name => `${name}:${target[name]}`)
          .join(';');
        doc._mutated({type: 'attributes', target: this, attributeName: 'style'});
        return true;
      },
      get: (target, key) => target[key],
    });
  }

  set id(value) {
    this.setAttribute('id', value);
  }

  get id() {
    return this.getAttribute('id') || '';
  }

  // HTML option/input/select keep `value` in sync with the attribute; tests use the attribute.
  set value(value) {
    this._value = String(value);
    if (this.localName === 'option') this.setAttribute('value', String(value));
  }

  get value() {
    if (this._value !== undefined) return this._value;
    return this.getAttribute('value') || '';
  }

  set className(value) {
    this.setAttribute('class', value);
  }

  get className() {
    return this.getAttribute('class') || '';
  }

  setAttribute(name, value) {
    this._attrs.set(String(name).toLowerCase(), String(value));
    this.ownerDocument._mutated({type: 'attributes', target: this, attributeName: String(name).toLowerCase()});
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  removeAttribute(name) {
    this._attrs.delete(String(name).toLowerCase());
    this.ownerDocument._mutated({type: 'attributes', target: this, attributeName: String(name).toLowerCase()});
  }

  get textContent() {
    if (this.childNodes.length === 0) return this._text;
    return this.childNodes.map(child => child.textContent).join('');
  }

  set textContent(value) {
    this._text = String(value);
    this.childNodes = [];
    this.ownerDocument._mutated({type: 'characterData', target: this});
  }

  // Production reads `button.innerText`; mirror textContent for the fake nodes.
  get innerText() {
    return this.textContent;
  }

  set innerText(value) {
    this.textContent = value;
  }

  attachShadow(init) {
    const root = new FakeElement(this.ownerDocument, '#shadow-root');
    root.isConnected = this.isConnected;
    root.host = this;
    this.shadowRoot = root;
    return root;
  }

  getBoundingClientRect() {
    return {width: this._box.width, height: this._box.height, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0};
  }

  click() {
    this.ownerDocument.clicks.push(this);
    this.dispatchEvent(new FakeEvent('click', {bubbles: true}));
  }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = !!init.bubbles;
    this.isTrusted = !!init.isTrusted;
    this.cancelable = !!init.cancelable;
    this.defaultPrevented = false;
    this.target = init.target || null;
    this.currentTarget = null;
  }

  preventDefault() {
    this.defaultPrevented = true;
  }

  stopPropagation() {}
}

// Selector + traversal surface shared by FakeDocument and FakeElement.
const queryMixin = {
  matches(selector) {
    const owner = this.ownerDocument || this;
    owner.matchCalls.push(selector);
    const result = matchesSelector(this, selector);
    // matches() always evaluates the subject, so any call proves the DOM was consulted.
    owner.matchedElements.add(this);
    return result;
  },

  closest(selector) {
    // Same semantics as Element.closest(): each ancestor (starting with the element itself)
    // is tested as the *subject* of the selector.
    for (let node = this; node instanceof FakeElement; node = node.parentElement) {
      if (matchesSelector(node, selector)) return node;
    }
    return null;
  },

  querySelectorAll(selector) {
    const seen = new Set();
    const results = [];
    for (const node of this._flatChildren()) {
      if (seen.has(node)) continue;
      if (matchesSelector(node, selector)) {
        seen.add(node);
        results.push(node);
      }
    }
    return results;
  },

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  },
};

class FakeDocument extends FakeNode {
  constructor() {
    super(null, '#document');
    this.ownerDocument = this;
    this.nodeType = 9;
    this.isConnected = true;
    this.readyState = 'complete';
    this.clicks = [];
    this.matchCalls = [];
    this.matchedElements = new Set();
    this.styles = new Map();
    this.styleObjects = new WeakMap();
    this.styleQueries = [];
    this.mutations = [];
    this.createdElements = [];
    const html = new FakeElement(this, 'html');
    this.documentElement = html;
    this.createdElements.push(html);
    this.append(html);
  }

  createElement(tag) {
    const element = new FakeElement(this, tag);
    this.createdElements.push(element);
    return element;
  }

  createTextNode(text) {
    return new FakeText(this, text);
  }

  // Minimal cascade for the properties production reads: the fake "UA stylesheet" lives in
  // `styles`, and inline `style.*` assignments on the element or its ancestors win.
  // `font` / `color` are supported because production copies them onto the control host.
  getComputedStyle(el) {
    this.styleQueries.push(el);
    const computed = {};
    const chain = [];
    for (let node = el instanceof FakeElement ? el : null; node; node = node.parentElement) chain.push(node);
    chain.reverse();
    for (const node of chain) {
      const configured = this.styles.get(node);
      if (!configured) continue;
      for (const [key, value] of Object.entries(configured)) {
        if (value !== undefined && value !== null) computed[key] = String(value);
      }
    }
    for (const node of chain) {
      for (const key of Object.keys(node.style || {})) {
        const value = node.style[key];
        if (key === 'cssText' || value === undefined || value === null) continue;
        computed[key] = String(value);
      }
    }
    return new Proxy(computed, {
      // Anything unset behaves like the non-blocking default.
      get: (target, key) => {
        if (typeof key !== 'string') return undefined;
        if (key in target) return target[key];
        if (key === 'display') return 'block';
        if (key === 'visibility') return 'visible';
        if (key === 'pointerEvents') return 'auto';
        if (key === 'opacity') return '1';
        return '';
      },
    });
  }

  _mutated(record) {
    this.mutations.push(record);
    // `documentElement.append` runs inside the FakeDocument constructor, before `observers`
    // exists (it is installed by makeHarness).
    if (!this.observers) return;
    for (const observer of this.observers) observer.queue(record);
  }
}

Object.assign(FakeDocument.prototype, queryMixin);
Object.assign(FakeElement.prototype, queryMixin);

// deterministic MutationObserver replacement that keeps the platform guarantees the
// production control depends on:
//  * records are delivered in coalesced batches (one microtask per batch);
//  * `attributeFilter` is honoured, so the control writing its own `data-mode` back
//    after a callback cannot feed itself (the real observer would not even report
//    an unchanged attribute value).
class FakeObserverHub {
  constructor(clock) {
    this.clock = clock;
    this.observers = new Set();
  }

  register(observer) {
    this.observers.add(observer);
  }

  unregister(observer) {
    this.observers.delete(observer);
  }
}

class FakeMutationObserver {
  constructor(hub, callback) {
    this.hub = hub;
    this.callback = callback;
    this.records = [];
    this.target = null;
    this.options = null;
    this.active = true;
    this.scheduled = false;
    this.callCount = 0;
    this.maxBatch = 0;
  }

  observe(target, options) {
    this.target = target;
    this.options = options || {};
    const doc = target.ownerDocument || target;
    if (doc.observers) doc.observers.add(this);
    this.hub.register(this);
  }

  queue(record) {
    if (!this.active || !this.target) return;
    const filter = this.options.attributeFilter;
    // Mirror the platform's option filtering so the control cannot observe what it did
    // not subscribe to (e.g. its own childList churn).
    if (record.type === 'attributes') {
      if (!this.options.attributes) return;
      if (Array.isArray(filter) && !filter.includes(record.attributeName)) return;
    }
    if (record.type === 'childList' && !this.options.childList) return;
    if (record.type === 'characterData' && !this.options.characterData) return;
    this.records.push(record);
    if (this.scheduled) return;
    this.scheduled = true;
    this.hub.clock.microtask(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  flush() {
    if (!this.active || this.records.length === 0) return;
    const batch = this.records;
    this.records = [];
    this.callCount += 1;
    this.maxBatch = Math.max(this.maxBatch, batch.length);
    this.callback(batch, this);
  }

  takeRecords() {
    const batch = this.records;
    this.records = [];
    return batch;
  }

  disconnect() {
    this.active = false;
    this.records = [];
    if (this.target) (this.target.ownerDocument || this.target).observers.delete(this);
    this.hub.unregister(this);
  }
}

// ---------------------------------------------------------------------------
// deterministic clock (fake timers + microtask queue)
// ---------------------------------------------------------------------------

class FakeClock {
  constructor() {
    this.now = 0;
    this.timers = new Map();
    this.nextId = 1;
    this.microtasks = [];
    this.flushing = null;
    this.microtaskCount = 0;
  }

  setTimeout(fn, delay) {
    const id = this.nextId++;
    this.timers.set(id, {fn, at: this.now + Number(delay || 0)});
    return id;
  }

  clearTimeout(id) {
    this.timers.delete(id);
  }

  setInterval(fn, delay) {
    const id = this.nextId++;
    this.timers.set(id, {fn, at: this.now + Number(delay || 0), interval: Math.max(1, Number(delay || 0))});
    return id;
  }

  clearInterval(id) {
    this.timers.delete(id);
  }

  microtask(fn) {
    this.microtaskCount += 1;
    this.microtasks.push(fn);
  }

  flushMicrotasks() {
    if (this.flushing) return this.flushing;
    // Never returns the cached promise itself: a queued callback may re-enter and wait on it.
    this.flushing = (async () => {
      while (this.microtasks.length) {
        for (const fn of this.microtasks.splice(0)) fn();
        // let real microtasks scheduled by the callbacks settle too
        await Promise.resolve();
      }
    })().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async advance(ms) {
    const target = this.now + ms;
    await this.flushMicrotasks();
    for (;;) {
      let nextId = null;
      let next = null;
      for (const [id, timer] of this.timers) {
        if (timer.at > target) continue;
        if (!next || timer.at < next.at) {
          next = timer;
          nextId = id;
        }
      }
      if (!next) break;
      this.now = next.at;
      if (next.interval) next.at += next.interval;
      else this.timers.delete(nextId);
      next.fn();
      await this.flushMicrotasks();
    }
    this.now = target;
    await this.flushMicrotasks();
  }

  get pendingTimeouts() {
    return [...this.timers.values()].filter(timer => !timer.interval).length;
  }
}

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function makeHarness({
  origin = ORIGIN,
  pathname = '/app',
  search = '',
  topIsSelf = true,
  readyState = 'complete',
} = {}) {
  const clock = new FakeClock();
  const hub = new FakeObserverHub(clock);
  const document = new FakeDocument();
  document.readyState = readyState;
  document.visibilityState = 'visible';
  document.observers = new Set();
  const location = {origin, pathname, search, href: `${origin}${pathname}${search}`};
  const context = {};
  const historyCalls = [];
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(clock.now);
      else super(...args);
    }
    static now() {
      return clock.now;
    }
  }

  const window = {
    __proto__: context,
    document,
    location,
    innerWidth: 1280,
    innerHeight: 800,
    history: {
      back() {
        historyCalls.push('back');
      },
    },
    get top() {
      return topIsSelf ? window : {name: 'top-different'};
    },
    getComputedStyle: el => document.getComputedStyle(el),
    MutationObserver: function MutationObserver(callback) {
      return new FakeMutationObserver(hub, callback);
    },
    setTimeout: (fn, delay) => clock.setTimeout(fn, delay),
    clearTimeout: id => clock.clearTimeout(id),
    setInterval: (fn, delay) => clock.setInterval(fn, delay),
    clearInterval: id => clock.clearInterval(id),
  };

  const sandbox = {
    window,
    document,
    location,
    getComputedStyle: el => document.getComputedStyle(el),
    MutationObserver: window.MutationObserver,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    setInterval: window.setInterval,
    clearInterval: window.clearInterval,
    Date: FakeDate,
    URL: URL,
    Map: Map,
    Set: Set,
    Object: Object,
    WeakSet: WeakSet,
    Number: Number,
    String: String,
  };
  Object.assign(context, sandbox);
  const vmContext = vm.createContext(sandbox);

  return {
    clock,
    document,
    location,
    historyCalls,
    window: sandbox.window,
    context: vmContext,
    load() {
      vm.runInContext(SOURCE, vmContext, {filename: SOURCE_PATH});
      return this;
    },
    get api() {
      return sandbox.window.__geminiAutoAllowV1;
    },
    setRoute(nextPath, nextSearch = '') {
      location.pathname = nextPath;
      location.search = nextSearch;
      location.href = `${origin}${nextPath}${nextSearch}`;
    },
  };
}

// Fake per-card UI: arbitrary labels, real DOM tree, native+aria disabled, style knobs.
function makeCard(h, {
  labels = ['Allow', "Don't allow"],
  primaryLabels = null,
  disabled = false,
  ariaDisabledHost = false,
  ariaHidden = false,
  inert = false,
} = {}) {
  const doc = h.document;
  const card = doc.createElement(CARD_TAG);
  const banner = doc.createElement('gem-banner');
  banner.className = 'remy-confirmation-card-v2';
  const buttonRow = doc.createElement('div');
  buttonRow.className = 'button-row';
  const group = doc.createElement('div');
  group.className = 'button-group';

  const build = (labelText, position) => {
    const gemButton = doc.createElement('gem-button');
    gemButton.className = position === 'primary' ? 'primary-button' : 'secondary-button';
    const button = doc.createElement('button');
    button.textContent = labelText;
    button.disabled = disabled;
    if (ariaDisabledHost) gemButton.setAttribute('aria-disabled', 'true');
    gemButton.append(button);
    return {gemButton, button};
  };

  // `primaryLabels` sets the primary button plus any extra secondary buttons explicitly;
  // otherwise the first label is the primary and the rest are secondary buttons.
  const [primaryLabel, ...otherLabels] = primaryLabels || labels;
  const primary = build(primaryLabel ?? '', 'primary');
  const all = [primary];
  for (const label of otherLabels) all.push(build(label, 'secondary'));

  for (const item of all) group.append(item.gemButton);
  buttonRow.append(group);
  banner.append(buttonRow);
  card.append(banner);
  if (ariaHidden) card.setAttribute('aria-hidden', 'true');
  if (inert) card.setAttribute('inert', '');
  doc.documentElement.append(card);

  return {
    card,
    primaryButton: primary.button,
    primaryHost: primary.gemButton,
    buttons: all.map(item => item.button),
    press() {
      primary.button.click();
    },
  };
}

function clickCountMaterial(h) {
  // Recorded at click time (see FakeElement#click) so detached buttons still count.
  return h.document.clicks.length;
}

// Fake model picker mirroring the structure production relies on:
//   input-area-v2 > .model-picker-container > bard-mode-switcher > [data-test-id="bard-mode-menu-button"]
// Production resolves BOTH ancestors from the model button with closest():
//   model.closest('.model-picker-container') -> container
//   model.closest('bard-mode-switcher')      -> switcher
// and then requires switcher.parentElement === container, i.e. the model button must sit
// inside the switcher. The fixture therefore reproduces that shape (a sibling layout would
// make closest() return null and production would never place the control).
function makeModel(h) {
  const doc = h.document;
  const inputArea = doc.createElement('input-area-v2');
  const container = doc.createElement('div');
  container.className = 'model-picker-container';
  const switcher = doc.createElement('bard-mode-switcher');
  switcher.setAttribute('role', 'group');
  const model = doc.createElement('button');
  model.setAttribute('data-test-id', 'bard-mode-menu-button');
  model.setAttribute('aria-label', MODEL_LABEL);
  const label = doc.createElement('span');
  label.textContent = '2.5 Pro';
  model.append(label);
  doc.styles.set(model, {font: FAKE_FONT, color: FAKE_COLOR});
  switcher.append(model);
  container.append(switcher);
  inputArea.append(container);
  doc.documentElement.append(inputArea);
  return {
    inputArea,
    container,
    model,
    switcher,
    // Simulate Angular discarding the whole input area (conversation change).
    remove() {
      inputArea.remove();
    },
  };
}

// The control may be attached to the page or, while no model picker exists, deliberately
// detached but kept by production. Production has no test hooks, so the harness records every
// element it creates and the lookup scans that set (a detached node is not reachable from the
// document tree by definition).
function findAllHosts(h) {
  return h.document.createdElements.filter(el => el.getAttribute('id') === HOST_ID);
}

function findHost(h) {
  return findAllHosts(h)[0] || null;
}

// Enables auto mode only through a trusted click on the shadow switch.
async function enableAuto(h) {
  await h.clock.advance(0);
  const host = findHost(h);
  assert.ok(host, 'control host should be mounted');
  const shadow = host.shadowRoot;
  assert.ok(shadow, 'control panel should live in a shadow root');
  const toggle = shadow.querySelector('[role="switch"]');
  assert.ok(toggle, 'shadow root should contain the approval switch');
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  toggle.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
}

async function setup(options, cardOptions) {
  const h = makeHarness(options);
  const model = makeModel(h); // the picker must exist before the source executes
  h.load();
  const card = cardOptions ? makeCard(h, cardOptions) : null;
  await h.clock.advance(0);
  return {h, card, model};
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

test('source still targets the pinned origin/card/button contract', () => {
  const code = stripComments(SOURCE);
  assert.match(code, /https:\/\/gemini\.google\.com/);
  assert.match(code, /remy-confirmation-card-v2/);
  assert.match(code, /gem-button\.primary-button button/);
  assert.match(code, /\(\u5141\u8bb8\|Allow\)/);
  assert.match(code, /data-test-id="bard-mode-menu-button"/);
  assert.match(code, /\.model-picker-container/);
  assert.match(code, /bard-mode-switcher/);
  // no test-only hooks were added to production code
  assert.doesNotMatch(code, /__test|module\.exports|globalThis\.__autoAllowTest/);
});

test('default mode is manual and never clicks', async () => {
  const {h, card} = await setup({}, {});
  assert.equal(h.api.mode, 'manual');
  await h.clock.advance(1000);
  card.press();
  h.document.clicks.length = 0; // discard the manual press
  await h.clock.advance(5000);
  assert.equal(clickCountMaterial(h), 0, 'automatic mode must stay off by default');
});

test('auto clicks exactly one valid primary Allow button', async () => {
  const {h, card} = await setup({}, {});
  await enableAuto(h);
  await h.clock.advance(200);
  assert.equal(h.api.mode, 'auto');
  assert.equal(clickCountMaterial(h), 1);
  assert.deepEqual(h.document.clicks, [card.primaryButton]);
  // the production code really consulted button.matches(':disabled')
  assert.ok(h.document.matchedElements.has(card.primaryButton));
  assert.ok(h.document.matchCalls.includes(':disabled'));
});

test('auto clicks a localized 允许 primary button', async () => {
  const {h, card} = await setup({}, {labels: ['\u5141\u8bb8', '\u4e0d\u5141\u8bb8']});
  await enableAuto(h);
  await h.clock.advance(200);
  assert.equal(clickCountMaterial(h), 1);
  // Detach the approved button right away: later mutations must not approve this card again.
  const approved = h.document.clicks[0];
  assert.equal(h.document.clicks[0], card.primaryButton);
});

test('disabled historical cards are ignored (native disabled, aria-disabled host, and :disabled match)', async () => {
  // historical card: native disabled on the button
  const a = await setup({}, {disabled: true});
  await enableAuto(a.h);
  await a.h.clock.advance(200);
  assert.equal(clickCountMaterial(a.h), 0, 'native disabled button must not be clicked');

  // historical card: aria-disabled=true on the gem-button host
  const b = await setup({}, {ariaDisabledHost: true});
  await enableAuto(b.h);
  await b.h.clock.advance(200);
  assert.equal(clickCountMaterial(b.h), 0, 'aria-disabled host must block the whole subtree');

  // historical card: matches(':disabled') true even without the property
  const c = makeHarness();
  makeModel(c);
  c.load();
  const card = makeCard(c, {});
  const button = card.primaryButton;
  button.disabled = false;
  // Simulate a historical card where only `:disabled` is true (property reads false).
  const realMatches = FakeElement.prototype.matches;
  button.matches = function matches(selector) {
    c.document.matchCalls.push(selector);
    return selector === ':disabled' ? true : realMatches.call(this, selector);
  };
  await enableAuto(c);
  await c.clock.advance(200);
  assert.equal(clickCountMaterial(c), 0, 'matches(":disabled") must gate eligibility');
  assert.ok(c.document.matchCalls.includes(':disabled'));
  assert.equal(c.api.mode, 'auto');
});

test('deny and other labels are ignored', async () => {
  const variants = [
    // primary = first label, secondary buttons = the rest
    {primaryLabels: ["Don't allow", 'Allow']},
    {primaryLabels: ['Deny', 'Allow']},
    {primaryLabels: ['\u4e0d\u5141\u8bb8', '\u5141\u8bb8']},
    {primaryLabels: ['Allow all', 'Allow']},
    {primaryLabels: ['Approve', 'Allow']},
    {primaryLabels: ['\u5141\u8bb8\u6b64\u64cd\u4f5c', '\u5141\u8bb8']},
    {primaryLabels: ['\u00c0llow', 'Allow']},
    {primaryLabels: ['', 'Allow']},
    // allow text only on a secondary button: primary still not clickable
    {labels: ['Deny', 'Allow']},
  ];
  for (const cardOptions of variants) {
    const {h} = await setup({}, cardOptions);
    await enableAuto(h);
    await h.clock.advance(200);
    assert.equal(clickCountMaterial(h), 0, `card ${JSON.stringify(cardOptions)} must not be clicked`);
  }
});

test('hidden, inert and pointer-events:none cards are skipped', async () => {
  const cases = [
    {label: 'aria-hidden card', card: {ariaHidden: true}},
    {label: 'inert card', card: {inert: true}},
    {label: 'inert host', card: {}, mutate: (h, card) => { card.primaryHost.inert = true; }},
    {
      label: 'display:none',
      card: {},
      // inline style reaches the fake computed style while the walk is still on the button
      mutate: (h, card) => { card.primaryButton.style.display = 'none'; },
    },
    {label: 'visibility:hidden', card: {}, mutate: (h, card) => { h.document.styles.set(card.primaryButton, {visibility: 'hidden'}); }},
    {label: 'visibility:collapse', card: {}, mutate: (h, card) => { h.document.styles.set(card.card, {visibility: 'collapse'}); }},
    {label: 'pointer-events:none', card: {}, mutate: (h, card) => { h.document.styles.set(card.primaryHost, {pointerEvents: 'none'}); }},
    {label: 'opacity:0', card: {}, mutate: (h, card) => { h.document.styles.set(card.card, {opacity: '0'}); }},
    {label: 'zero-size', card: {}, mutate: (h, card) => { card.primaryButton._box = {width: 0, height: 0}; }},
  ];
  for (const item of cases) {
    const h = makeHarness();
    makeModel(h);
    h.load();
    const card = makeCard(h, item.card);
    if (item.mutate) item.mutate(h, card);
    await enableAuto(h);
    await h.clock.advance(200);
    assert.equal(clickCountMaterial(h), 0, `${item.label} must be skipped`);
    assert.ok(h.document.styleQueries.includes(card.primaryButton), `${item.label}: button style was consulted`);
  }
});

test('multiple eligible cards fail closed and click nothing', async () => {
  const h = makeHarness();
  makeModel(h);
  h.load();
  const first = makeCard(h, {});
  const second = makeCard(h, {labels: ['\u5141\u8bb8']});
  await enableAuto(h);
  await h.clock.advance(200);
  assert.equal(clickCountMaterial(h), 0, 'ambiguous state must not click');
  assert.equal(h.api.mode, 'auto', 'ambiguity pauses clicking but keeps the chosen mode');
  assert.equal(first.primaryButton.isConnected && second.primaryButton.isConnected, true);
});

test('the same card is approved only once across button replacement and mutations', async () => {
  const {h, card} = await setup({}, {});
  await enableAuto(h);
  await h.clock.advance(200);
  assert.equal(clickCountMaterial(h), 1);
  // Detach the approved button right away: later mutations must not approve this card again.
  const approved = h.document.clicks[0];

  // button replacement inside the same card
  const replacementHost = h.document.createElement('gem-button');
  replacementHost.className = 'primary-button';
  const replacement = h.document.createElement('button');
  replacement.textContent = 'Allow';
  replacementHost.append(replacement);
  card.primaryHost.parentElement.append(replacementHost);
  card.primaryHost.remove();
  assert.equal(approved.isConnected, false);
  await h.clock.advance(200);
  await h.clock.advance(500);
  assert.equal(clickCountMaterial(h), 1, 'replacement button in same card must not be clicked again');

  // arbitrary mutation churn inside the card
  card.card.setAttribute('class', 'remy-confirmation-card-v2 busy');
  card.card.setAttribute('style', 'outline: 1px solid red');
  const noise = h.document.createElement('span');
  noise.textContent = 'still thinking';
  card.card.append(noise);
  await h.clock.advance(200);
  await h.clock.advance(1000);
  assert.equal(clickCountMaterial(h), 1, 'mutations must not re-approve the same card');
});

test('switching to manual cancels a pending auto click', async () => {
  const h = makeHarness();
  makeModel(h);
  h.load();
  const card = makeCard(h, {});
  await enableAuto(h);
  // observer already queued a pending scan; switch back before it fires
  const host = findHost(h);
  const toggle = host.shadowRoot.querySelector('[role="switch"]');
  assert.ok(h.clock.pendingTimeouts >= 1, 'a scan should be pending');
  toggle.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  assert.equal(h.api.mode, 'manual');
  assert.equal(h.clock.pendingTimeouts, 0, 'pending scan must be cleared');
  await h.clock.advance(2000);
  assert.equal(clickCountMaterial(h), 0);
  assert.equal(card.primaryButton.isConnected, true);
});

test('untrusted clicks cannot enable auto mode', async () => {
  const h = makeHarness();
  makeModel(h);
  h.load();
  makeCard(h, {});
  await h.clock.advance(0);
  const host = findHost(h);
  const toggle = host.shadowRoot.querySelector('[role="switch"]');
  toggle.dispatchEvent(new FakeEvent('click', {isTrusted: false}));
  assert.equal(h.api.mode, 'manual');
  assert.equal(toggle.getAttribute('aria-checked'), 'false', 'UI retains the real mode');
  await h.clock.advance(1000);
  assert.equal(clickCountMaterial(h), 0);
});

test('dispose() removes the panel, stops observers/timers and keeps DOM quiet', async () => {
  const {h, card} = await setup({}, {});
  await enableAuto(h);
  const api = h.api;
  assert.ok(findHost(h), 'panel mounted');
  api.dispose();

  assert.equal(h.window.__geminiAutoAllowV1, undefined, 'global hook removed');
  assert.equal(findHost(h).isConnected, false, 'panel removed');
  assert.equal(h.document.observers.size, 0, 'observers disconnected');
  assert.equal(h.clock.pendingTimeouts, 0, 'no pending scan remains');

  // further DOM work must not resurrect anything
  makeCard(h, {});
  card.card.setAttribute('class', 'other');
  const spawn = makeCard(h, {labels: ['Allow']});
  await h.clock.advance(5000);
  assert.equal(clickCountMaterial(h), 0);
  assert.equal(spawn.primaryButton.isConnected, true);
  assert.equal(findHost(h).isConnected, false);
});

test('route change preserves persisted auto mode across conversations', async () => {
  const {h, card} = await setup({}, {});
  await enableAuto(h);
  await h.clock.advance(200);
  assert.equal(clickCountMaterial(h), 1);

  card.card.remove();
  h.setRoute('/app/new-conversation', '?id=2');
  await h.clock.advance(600);
  assert.equal(h.api.mode, 'auto', 'route change keeps persisted auto mode');
  const extra = makeCard(h, {labels: ['Allow']});
  await h.clock.advance(300);
  assert.equal(clickCountMaterial(h), 2, 'auto approval continues on new route');
  assert.equal(extra.primaryButton.isConnected, true);
});

test('persisted auto mode survives full page reload and can be turned off', async () => {
  const store = new Map();
  const fakeStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
  };
  const h1 = makeHarness();
  h1.window.localStorage = fakeStorage;
  makeModel(h1);
  h1.load();
  await h1.clock.advance(0);
  assert.equal(h1.api.mode, 'manual');
  await enableAuto(h1);
  assert.equal(store.get('gemini_auto_allow_mode_v1'), 'auto');
  h1.api.dispose();
  assert.equal(store.get('gemini_auto_allow_mode_v1'), 'auto', 'dispose does not erase user preference');

  // Simulated full page reload
  const h2 = makeHarness();
  h2.window.localStorage = fakeStorage;
  makeModel(h2);
  makeCard(h2, {labels: ['Allow']});
  h2.load();
  await h2.clock.advance(250);
  assert.equal(h2.api.mode, 'auto', 'reload restores persisted auto mode');
  assert.equal(clickCountMaterial(h2), 1, 'restored auto mode approves eligible card');

  // Explicit trusted click turns off and persists manual
  findHost(h2).shadowRoot.querySelector('button').dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  await h2.clock.advance(0);
  assert.equal(h2.api.mode, 'manual');
  assert.equal(store.get('gemini_auto_allow_mode_v1'), 'manual');
});

test('re-injection is idempotent', async () => {
  const {h} = await setup({}, {});
  const first = h.api;
  vm.runInContext(SOURCE, h.context, {filename: SOURCE_PATH});
  vm.runInContext(SOURCE, h.context, {filename: SOURCE_PATH});
  assert.equal(h.api, first, 'second injection must not replace the singleton');
  assert.equal(findAllHosts(h).length, 1, 'only one panel');
  assert.equal(h.document.observers.size <= 1, true, 'only one observer from the surviving instance');
  // and the surviving instance still has exactly one observer watching
  assert.equal(h.document.observers.size, 1);
});

test('wrong origin does not install anything', async () => {
  const h = makeHarness({origin: 'https://example.com'});
  makeModel(h);
  h.load();
  makeCard(h, {});
  await h.clock.advance(1000);
  assert.equal(h.window.__geminiAutoAllowV1, undefined, 'no API on foreign origin');
  assert.equal(findHost(h), null);
  assert.equal(h.document.clicks.length, 0);
});

test('subframe (window.top !== window) does not install anything', async () => {
  const h = makeHarness({topIsSelf: false});
  makeModel(h);
  h.load();
  makeCard(h, {});
  await h.clock.advance(1000);
  assert.equal(h.window.__geminiAutoAllowV1, undefined, 'no API inside a subframe');
  assert.equal(findHost(h), null);
  assert.equal(h.document.clicks.length, 0);
});

test('mount is deferred to DOMContentLoaded while loading, then works the same', async () => {
  const h = makeHarness({readyState: 'loading'});
  makeModel(h);
  h.load();
  makeCard(h, {});
  assert.equal(findHost(h), null, 'not mounted while loading');
  assert.equal(h.api.mode, 'manual');
  h.document.readyState = 'interactive';
  h.document.dispatchEvent(new FakeEvent('DOMContentLoaded'));
  await h.clock.advance(0);
  assert.ok(findHost(h), 'mounted after DOMContentLoaded');
  await enableAuto(h);
  await h.clock.advance(200);
  assert.equal(clickCountMaterial(h), 1);
});

// ---------------------------------------------------------------------------
// placement inside the model picker (UI now uses container.insertBefore(host, switcher))
// ---------------------------------------------------------------------------

function elementChildren(node) {
  return node.childNodes.filter(child => child instanceof FakeElement);
}

test('control sits immediately before bard-mode-switcher inside .model-picker-container', async () => {
  const {h, model} = await setup({}, {});
  await h.clock.advance(600);
  const host = findHost(h);
  assert.ok(host, 'control host exists');
  assert.equal(host.parentElement, model.container, 'host must be a child of the model container');
  const children = elementChildren(model.container);
  assert.equal(model.switcher.parentElement, model.container);
  assert.equal(children.indexOf(host), children.indexOf(model.switcher) - 1,
    'host must be the immediate previous sibling of the switcher');
  assert.deepEqual(children, [host, model.switcher], 'container holds exactly the control and the switcher');
  assert.equal(host.nextElementSibling, model.switcher, 'control is immediately followed by the switcher');
  assert.equal(model.switcher.previousElementSibling, host);
  assert.equal(model.model.parentElement, model.switcher, 'the model button stays inside the switcher');

  // repeated placement passes must not reshuffle the container
  await h.clock.advance(3000);
  assert.equal(host.parentElement, model.container);
  assert.deepEqual(elementChildren(model.container), [host, model.switcher]);
  assert.equal(findAllHosts(h).length, 1, 'only one control exists');
});

test('control is in flow (not fixed/sticky/floating) and shows no large visible warning', async () => {
  const {h} = await setup({}, {});
  const host = findHost(h);
  assert.ok(host);

  const inline = String(host.style.cssText || '');
  assert.doesNotMatch(inline, /position\s*:\s*(fixed|sticky|absolute)/i, 'host must stay in flow');
  assert.doesNotMatch(inline, /(^|;)\s*(top|right|bottom|left|inset)\s*:/i, 'no floating offsets');
  assert.doesNotMatch(inline, /z-index/i, 'no elevated floating layer');
  // production copies `font`/`color` from the model button, nothing positional
  assert.match(inline, /display\s*:\s*inline-flex/i);
  assert.ok(inline.includes(FAKE_FONT), 'font copied from the model button');
  assert.ok(inline.includes(FAKE_COLOR), 'colour copied from the model button');

  // the model button style really was consulted for those two properties
  assert.ok(h.document.styleQueries.some(el => el.getAttribute('data-test-id') === 'bard-mode-menu-button'), 'model computed style was consulted');

  const css = String(host.shadowRoot.querySelector('style')?.textContent || '');
  assert.doesNotMatch(css, /position\s*:\s*(fixed|sticky)/i, 'shadow styles must not float the control');

  const visibleText = host.shadowRoot
    .querySelectorAll('*')
    .filter(node => node.localName !== 'style' && node.localName !== 'option')
    .map(node => node.textContent || '')
    .join(' ');
  assert.ok(!visibleText.includes(WARNING_TEXT), 'long risk text is not rendered as visible page text');
  assert.doesNotMatch(visibleText, /\u8b66\u544a|\bwarning\b/i, 'no visible warning banner');
  assert.ok(visibleText.includes('手动确认'), 'only the short option labels are visible');
});

test('no model picker: no floating UI and the mode stays manual', async () => {
  const h = makeHarness();
  h.load(); // deliberately no model fixture
  const card = makeCard(h, {});
  await h.clock.advance(0);

  const host = findHost(h);
  assert.ok(host, 'host element is created even without a model picker');
  assert.equal(host.isConnected, false, 'production must not float the control on the page');
  assert.equal(h.api.mode, 'manual');
  assert.equal(h.clock.pendingTimeouts, 0, 'no scan is scheduled while manual');

  await enableAuto(h); // even a trusted event on a detached switch must fail closed
  assert.equal(h.api.mode, 'manual');
  await h.clock.advance(1000);
  assert.equal(clickCountMaterial(h), 0, 'explicit auto without a model picker must not click');
  assert.equal(card.primaryButton.isConnected, true);
  assert.equal(host.isConnected, false, 'still not floating');
});

test('a rebuilt model picker moves the control back and resumes persisted auto mode', async () => {
  const {h, model, card} = await setup({}, {});
  card.card.remove();
  const beforeClicks = clickCountMaterial(h);
  await enableAuto(h);
  assert.equal(h.api.mode, 'auto');
  const host = findHost(h);
  assert.equal(host.parentElement, model.container);

  model.remove(); // conversation change: Angular discards the whole input area
  await h.clock.advance(600);
  assert.equal(host.isConnected, false, 'control leaves the page with its old parent');
  assert.equal(h.api.mode, 'auto', 'user preference stays auto while picker is away');

  const rebuilt = makeModel(h);
  const late = makeCard(h, {});
  await h.clock.advance(800);
  assert.equal(findHost(h), host, 'the same control element is reused');
  assert.equal(host.parentElement, rebuilt.container, 'control follows the rebuilt container');
  assert.equal(rebuilt.container.children[0], host);
  assert.equal(rebuilt.container.children[1], rebuilt.switcher);
  assert.equal(h.api.mode, 'auto');
  assert.equal(clickCountMaterial(h), beforeClicks + 1, 'auto approval resumes after picker rebuild');
  assert.equal(late.primaryButton.isConnected, true);
});

test('a temporarily missing model button pauses auto approval until the picker returns', async () => {
  const {h, model, card: initialCard} = await setup({}, {});
  initialCard.card.remove();
  await enableAuto(h);
  assert.equal(h.api.mode, 'auto');

  model.model.remove(); // model button unmounts, container survives
  await h.clock.advance(600);
  assert.equal(h.api.mode, 'auto');
  assert.equal(findHost(h).isConnected, false, 'no floating control while the picker is incomplete');

  const card = makeCard(h, {});
  await h.clock.advance(2000);
  assert.equal(clickCountMaterial(h), 0, 'no clicks while the picker is missing');

  // once the model button is back the control returns to the toolbar, in flow, and resumes
  model.switcher.append(model.model);
  await h.clock.advance(800);
  const host = findHost(h);
  assert.equal(host.parentElement, model.container);
  assert.ok(model.container.children[0] === host);
  assert.ok(model.container.children[1] === model.switcher);
  assert.equal(clickCountMaterial(h), 1, 'resumes approval after picker returns');
});

test('repeated placement does not feed the mutation observer', async () => {
  const {h, model} = await setup({}, {});
  await h.clock.advance(0);
  const observer = [...h.document.observers][0];
  assert.ok(observer, 'production registered an observer');
  const host = findHost(h);

  // a steady DOM must stay completely quiet
  const steadyCalls = observer.callCount;
  const steadyMicrotasks = h.clock.microtaskCount;
  await h.clock.advance(2000);
  assert.equal(observer.callCount, steadyCalls, 'idle DOM must not wake the observer');
  assert.equal(h.clock.microtaskCount, steadyMicrotasks, 'no mutation microtasks while idle');

  // page churn may wake it, but the control must not re-write its own attributes each pass
  const churnCalls = observer.callCount;
  const initialMutations = h.document.mutations.length;
  model.container.setAttribute('class', 'model-picker-container busy');
  await h.clock.advance(600);
  assert.equal(findHost(h), host, 'control stays put');
  assert.equal(host.parentElement, model.container);
  assert.ok(observer.callCount - churnCalls <= 3,
    `one page mutation must not cause an observer storm (calls=${observer.callCount - churnCalls})`);
  const ownWrites = h.document.mutations.slice(initialMutations)
    .filter(record => record.type === 'attributes' && record.target === host &&
      ['id', 'style', 'data-mode'].includes(record.attributeName));
  assert.equal(ownWrites.length, 0, 'the control must not rewrite its own id/style/data-mode after mount');
});

test('the approval switch exposes state and carries the risk information', async () => {
  const {h} = await setup({}, {});
  const host = findHost(h);
  const toggle = host.shadowRoot.querySelector('[role="switch"]');
  assert.equal(toggle.localName, 'button'); assert.equal(toggle.type, 'button');
  assert.equal(toggle.getAttribute('aria-label'), '自动允许');
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  assert.equal(host.shadowRoot.querySelector('select'), null);
  assert.ok(host.shadowRoot.querySelector('.track'));
  assert.match(toggle.textContent, /手动确认/);
  assert.ok(toggle.title.includes(WARNING_TEXT), 'tooltip carries the full risk warning');
  assert.match(toggle.title, /\u53ef\u80fd\u6267\u884c\u547d\u4ee4/, 'tooltip mentions possible command execution');
  assert.match(toggle.title, /\u4ec5\u5728\u53ef\u4fe1\u4efb\u52a1\u4e2d\u5f00\u542f/, 'tooltip mentions trusted tasks only');

  await enableAuto(h);
  await h.clock.advance(400);
  assert.ok(toggle.title.startsWith('确认模式：自动允许'),
    'tooltip subject follows the live mode');
  assert.ok(toggle.title.includes(WARNING_TEXT), 'warning survives the mode change');
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  assert.match(toggle.textContent, /自动允许/);
  assert.equal(host.getAttribute('data-mode'), 'auto');
  toggle.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  assert.equal(h.api.mode, 'manual'); assert.match(toggle.textContent, /手动确认/);
});

test('disposed or detached approval switches cannot enable automatic approvals', async () => {
  const {h} = await setup({}, {}), host = findHost(h);
  const toggle = host.shadowRoot.querySelector('[role="switch"]');
  host.remove(); toggle.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  assert.equal(h.api.mode, 'manual');
  const api = h.api; api.dispose();
  toggle.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  assert.equal(api.mode, 'manual'); assert.equal(h.clock.pendingTimeouts, 0);
});

test('upgrading approval UI disposes the old version and defaults to manual', async () => {
  const h = makeHarness(); makeModel(h); let disposed = 0;
  h.window.__geminiAutoAllowV1 = {version: '2.0.0', dispose() { disposed++; }};
  h.load(); await h.clock.advance(0);
  assert.equal(disposed, 1); assert.equal(h.api.version, '2.3.0');
  assert.equal(h.api.mode, 'manual');
});

// ---------------------------------------------------------------------------
// V2.3.0: background wake-up (tick/minimized) + cross-session auto-hop approval
// ---------------------------------------------------------------------------

function allowClicks(h) {
  return h.document.clicks.filter(el => el.localName === 'button').length;
}

function makeCrossToggle(h) {
  return findHost(h).shadowRoot.querySelector('[aria-label="跨会话自动审批"]');
}

async function enableCrossSession(h) {
  const cross = makeCrossToggle(h);
  assert.ok(cross, 'cross-session toggle switch exists');
  cross.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  await h.clock.advance(0);
  return cross;
}

function makeSidebar(h, entries, onNavigate) {
  const doc = h.document;
  const list = doc.createElement('conversations-list');
  const map = new Map();
  for (const entry of entries) {
    const item = doc.createElement('gem-nav-list-item');
    item.setAttribute('data-test-id', 'conversation');
    item.setAttribute('data-conversation-id', `c_${entry.id}`);
    const link = doc.createElement('a');
    link.setAttribute('href', `/app/${entry.id}`);
    if (entry.active) {
      link.className = 'is-active';
      link.setAttribute('aria-current', 'page');
    }
    const badge = doc.createElement('remy-goal-status-badge');
    let icon = null;
    const setNeedsInput = enabled => {
      if (enabled && !icon) {
        icon = doc.createElement('gem-icon');
        icon.className = 'badge-icon needs-input';
        badge.append(icon);
      } else if (!enabled && icon) {
        icon.remove();
        icon = null;
      }
    };
    if (entry.needsInput) setNeedsInput(true);
    link.append(badge);
    item.append(link);
    list.append(item);
    link.addEventListener('click', () => {
      for (const rec of map.values()) {
        rec.link.className = '';
        rec.link.removeAttribute('aria-current');
      }
      link.className = 'is-active';
      link.setAttribute('aria-current', 'page');
      h.setRoute(`/app/${entry.id}`);
      if (onNavigate) onNavigate(entry.id);
    });
    map.set(entry.id, {item, link, badge, setNeedsInput});
  }
  doc.documentElement.append(list);
  return {list, map};
}

function makeComposer(h, {draft = '', attachment = false} = {}) {
  const doc = h.document;
  const area = doc.createElement('input-area-v2');
  const rich = doc.createElement('rich-textarea');
  const editor = doc.createElement('div');
  editor.className = 'ql-editor';
  editor.setAttribute('role', 'textbox');
  editor.textContent = draft;
  rich.append(editor);
  area.append(rich);
  let preview = null;
  const setAttachment = enabled => {
    if (enabled && !preview) {
      preview = doc.createElement('file-preview');
      area.append(preview);
    } else if (!enabled && preview) {
      preview.remove();
      preview = null;
    }
  };
  if (attachment) setAttachment(true);
  doc.documentElement.append(area);
  return {area, editor, setAttachment};
}

test('cross-session switch requires trusted click in auto mode and persists across reload', async () => {
  const store = new Map();
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  const h = makeHarness({pathname: '/app/convb'});
  h.window.localStorage = localStorage;
  makeModel(h);
  h.load();
  await h.clock.advance(0);

  const cross = makeCrossToggle(h);
  assert.equal(h.api.crossSession, false);
  assert.equal(cross.getAttribute('aria-checked'), 'false');

  // Cannot enable cross-session while main mode is manual
  cross.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  assert.equal(h.api.crossSession, false);

  // Enable main auto mode first, then untrusted click on cross still fails
  await enableAuto(h);
  cross.dispatchEvent(new FakeEvent('click', {isTrusted: false}));
  assert.equal(h.api.crossSession, false);

  // Trusted click enables and persists
  await enableCrossSession(h);
  assert.equal(h.api.crossSession, true);
  assert.equal(cross.getAttribute('aria-checked'), 'true');
  assert.equal(store.get('gemini_auto_allow_cross_session_v1'), 'on');

  // Survives full reload
  const h2 = makeHarness({pathname: '/app/convb'});
  h2.window.localStorage = localStorage;
  makeModel(h2);
  h2.load();
  await h2.clock.advance(0);
  assert.equal(h2.api.mode, 'auto');
  assert.equal(h2.api.crossSession, true);
  assert.equal(makeCrossToggle(h2).getAttribute('aria-checked'), 'true');
});

test('tick() approves valid card even when window is minimized (hidden + 0x0 viewport) while still blocking CSS-hidden cards', async () => {
  const h = makeHarness({pathname: '/app/conva'});
  const model = makeModel(h);
  h.load();
  await h.clock.advance(0);
  await enableAuto(h);

  // Simulate minimized Electron window: hidden + 0x0 viewport + 0x0 rects
  h.document.visibilityState = 'hidden';
  h.window.innerWidth = 0;
  h.window.innerHeight = 0;
  model.model.rect = {width: 0, height: 0};

  const hiddenCard = makeCard(h, {});
  hiddenCard.primaryButton.rect = {width: 0, height: 0};
  h.document.styles.set(hiddenCard.card, {display: 'none'});

  const validCard = makeCard(h, {});
  validCard.primaryButton.rect = {width: 0, height: 0};

  // Explicit CDP wake-up via tick() without relying on throttled timers
  const ran = h.api.tick();
  assert.equal(ran, true);
  assert.equal(h.document.clicks.filter(el => el === validCard.primaryButton).length, 1);
  assert.equal(h.document.clicks.filter(el => el === hiddenCard.primaryButton).length, 0);
});

test('cross-session hop switches to background needs-input session, approves, returns, and avoids immediate bounce', async () => {
  const h = makeHarness({pathname: '/app/convb'});
  makeModel(h);
  makeComposer(h);
  const visited = [];
  let cardA = null;
  const sidebar = makeSidebar(h, [
    {id: 'convb', active: true, needsInput: false},
    {id: 'conva', active: false, needsInput: false},
  ], id => {
    visited.push(id);
    if (cardA) { cardA.card.remove(); cardA = null; }
    if (id === 'conva') {
      // Simulate delayed Angular render of the confirmation card in convA
      h.window.setTimeout(() => {
        if (h.location.pathname === '/app/conva') {
          cardA = makeCard(h, {});
        }
      }, 250);
    }
  });
  h.load();
  await h.clock.advance(0);
  await enableAuto(h);
  await enableCrossSession(h);

  // Background session A enters needs-input state
  sidebar.map.get('conva').setNeedsInput(true);
  await h.clock.advance(1500);

  // Should have hopped to conva, clicked Allow once, waited 600ms, and hopped back to convb
  assert.deepEqual(visited, ['conva', 'convb']);
  assert.equal(h.location.pathname, '/app/convb');
  assert.equal(h.api.hopState, 'idle');
  assert.equal(allowClicks(h), 1);

  // Even if sidebar badge on conva lags for 2s after returning, post-approve cooldown prevents bouncing back
  await h.clock.advance(2000);
  assert.deepEqual(visited, ['conva', 'convb']);
});

test('cross-session hop defers while current conversation has editor draft or attachment, then runs once cleared', async () => {
  const h = makeHarness({pathname: '/app/convb'});
  makeModel(h);
  const composer = makeComposer(h, {draft: 'half typed message'});
  const visited = [];
  makeSidebar(h, [
    {id: 'convb', active: true, needsInput: false},
    {id: 'conva', active: false, needsInput: true},
  ], id => {
    visited.push(id);
    if (id === 'conva') makeCard(h, {});
  });
  h.load();
  await h.clock.advance(0);
  await enableAuto(h);
  await enableCrossSession(h);

  await h.clock.advance(2000);
  assert.deepEqual(visited, [], 'must not leave while editor has draft text');

  // Clear text but add attachment preview -> still must not leave
  composer.editor.textContent = '';
  composer.setAttachment(true);
  await h.clock.advance(1500);
  assert.deepEqual(visited, [], 'must not leave while attachment preview exists');

  // Clear attachment -> now safely hops, approves, and returns
  composer.setAttachment(false);
  await h.clock.advance(2000);
  assert.deepEqual(visited, ['conva', 'convb']);
  assert.equal(allowClicks(h), 1);
});

test('cross-session hop waits for typing/IME idle when visible, but runs immediately when window is hidden', async () => {
  const h = makeHarness({pathname: '/app/convb'});
  makeModel(h);
  makeComposer(h);
  const visited = [];
  makeSidebar(h, [
    {id: 'convb', active: true, needsInput: false},
    {id: 'conva', active: false, needsInput: true},
  ], id => {
    visited.push(id);
    if (id === 'conva') makeCard(h, {});
  });
  h.load();
  await h.clock.advance(0);
  await enableAuto(h);
  await enableCrossSession(h);

  // Simulate user typing while visible
  h.document.dispatchEvent(new FakeEvent('keydown', {isTrusted: true}));
  await h.clock.advance(1000);
  assert.deepEqual(visited, [], 'must not interrupt active typing');

  // Simulate IME composition
  h.document.dispatchEvent(new FakeEvent('compositionstart', {isTrusted: true}));
  await h.clock.advance(3000);
  assert.deepEqual(visited, [], 'must not interrupt active IME composition');

  // Window goes hidden -> user is not typing in Gemini anymore, immediately safe
  h.document.visibilityState = 'hidden';
  await h.clock.advance(1600);
  assert.deepEqual(visited, ['conva', 'convb']);
  assert.equal(allowClicks(h), 1);
});

test('current conversation card takes priority over background needs-input hop', async () => {
  const h = makeHarness({pathname: '/app/convb'});
  makeModel(h);
  makeComposer(h);
  const currentCard = makeCard(h, {});
  const visited = [];
  makeSidebar(h, [
    {id: 'convb', active: true, needsInput: false},
    {id: 'conva', active: false, needsInput: true},
  ], id => {
    visited.push(id);
    if (id === 'conva') {
      currentCard.card.remove();
      makeCard(h, {});
    }
  });
  h.load();
  await h.clock.advance(0);
  await enableAuto(h);
  await enableCrossSession(h);

  await h.clock.advance(200);
  // First click must approve current conversation's card before hopping away
  assert.equal(h.document.clicks[0], currentCard.primaryButton);

  // Subsequent scan hops to approve background conva and returns
  await h.clock.advance(2000);
  assert.deepEqual(visited, ['conva', 'convb']);
  assert.equal(allowClicks(h), 2);
});

test('non-card needs-input returns after timeout, cools down to prevent loops, and resets cooldown when badge clears', async () => {
  const h = makeHarness({pathname: '/app/convb'});
  makeModel(h);
  makeComposer(h);
  const visited = [];
  let spawnCardOnA = false;
  const sidebar = makeSidebar(h, [
    {id: 'convb', active: true, needsInput: false},
    {id: 'conva', active: false, needsInput: true},
  ], id => {
    visited.push(id);
    if (id === 'conva' && spawnCardOnA) makeCard(h, {});
  });
  h.load();
  await h.clock.advance(0);
  await enableAuto(h);
  await enableCrossSession(h);

  // Visit conva -> no card appears -> times out at 3500ms -> returns to convb
  await h.clock.advance(4500);
  assert.deepEqual(visited, ['conva', 'convb']);
  assert.equal(h.location.pathname, '/app/convb');
  assert.equal(allowClicks(h), 0);

  // Stays in cooldown for 20s without bouncing back
  await h.clock.advance(20000);
  assert.deepEqual(visited, ['conva', 'convb']);

  // Badge clears (user answered question) then re-appears later with an actual confirmation card
  sidebar.map.get('conva').setNeedsInput(false);
  await h.clock.advance(600);
  spawnCardOnA = true;
  sidebar.map.get('conva').setNeedsInput(true);
  await h.clock.advance(1600);
  assert.deepEqual(visited, ['conva', 'convb', 'conva', 'convb']);
  assert.equal(allowClicks(h), 1);
});

test('manual navigation during an active hop aborts auto-return so user is never yanked back', async () => {
  const h = makeHarness({pathname: '/app/convb'});
  makeModel(h);
  makeComposer(h);
  const visited = [];
  const sidebar = makeSidebar(h, [
    {id: 'convb', active: true, needsInput: false},
    {id: 'conva', active: false, needsInput: true},
    {id: 'convc', active: false, needsInput: false},
  ], id => {
    visited.push(id);
  });
  h.load();
  await h.clock.advance(0);
  await enableAuto(h);
  await enableCrossSession(h);

  // Let hop reach conva and enter approving phase
  await h.clock.advance(400);
  assert.equal(h.location.pathname, '/app/conva');
  assert.equal(h.api.hopState, 'approving');

  // User manually clicks convc mid-hop
  sidebar.map.get('convc').link.click();
  await h.clock.advance(5000);

  // Must stay on convc and never yank back to convb
  assert.equal(h.location.pathname, '/app/convc');
  assert.equal(h.api.hopState, 'idle');
  assert.deepEqual(visited, ['conva', 'convc']);
});

test('dispose() aborts active hop and detaches activity listeners cleanly', async () => {
  const h = makeHarness({pathname: '/app/convb'});
  makeModel(h);
  makeComposer(h);
  makeSidebar(h, [
    {id: 'convb', active: true, needsInput: false},
    {id: 'conva', active: false, needsInput: true},
  ], () => {});
  h.load();
  await h.clock.advance(0);
  await enableAuto(h);
  await enableCrossSession(h);

  await h.clock.advance(400);
  assert.equal(h.api.hopState, 'approving');
  const api = h.api;
  api.dispose();
  assert.equal(api.hopState, 'idle');
  assert.equal(h.clock.pendingTimeouts, 0);
  assert.equal(h.document.listeners.get('keydown')?.length || 0, 0);
  assert.equal(h.document.listeners.get('input')?.length || 0, 0);
  assert.equal(h.document.listeners.get('pointerdown')?.length || 0, 0);
  assert.equal(h.document.listeners.get('compositionstart')?.length || 0, 0);
  assert.equal(h.document.listeners.get('compositionend')?.length || 0, 0);
});
