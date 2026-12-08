'use strict';

// Tests for /windows_debug/ui_workbench.js.
//
// The production file is executed verbatim inside a node:vm context backed by a small
// fake DOM (same style as test_auto_allow.cjs, copied here on purpose so the existing
// suite stays untouched). No npm packages, no network, no real Gemini page, no CDP.
//
// The fixture mirrors the recorded real DOM (DOM_FINDINGS.md):
//   .input-area-container
//     gemini-ui-workbench-v1        <- inserted by production, before the native area
//     input-area-v2                 <- native editor / stop / model picker
//   chat-window[class]              -> Task / 对话
//   remy-confirmation-card-v2 > gem-button.primary-button > button
//   model-response > copy-button > button
//   button.remy-plan-pill

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE_PATH = path.join(__dirname, process.env.GEMINI_V2_FIXTURE === '1' ? 'ui_workbench_v2.js' : 'ui_workbench.js');
const SOURCE = fs.readFileSync(SOURCE_PATH, 'utf8');
const ORIGIN = 'https://gemini.google.com';
const HOST_ID = 'gemini-ui-workbench-v1';
const CARD_TAG = 'remy-confirmation-card-v2';
const MODEL_SELECTOR = '[data-test-id="bard-mode-menu-button"]';
const TERMINAL_LOG = typeof process.stdout?.isTTY === 'boolean' && !process.env.NO_COLOR;

// ---------------------------------------------------------------------------
// selector engine (test double; implements only what the production source uses)
// ---------------------------------------------------------------------------

function splitGroups(textValue) {
  const groups = [];
  let depth = 0;
  let current = '';
  for (const char of textValue) {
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

function splitDescendant(textValue) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of textValue.trim()) {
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

function parseCompound(textValue) {
  const parsed = {tag: null, attrs: [], pseudo: [], classes: []};
  if (textValue === '*') return parsed;
  let rest = textValue;
  const tag = /^([a-zA-Z][\w-]*)(?=[.#:[]|$)/.exec(rest);
  if (tag) {
    parsed.tag = tag[1].toLowerCase();
    rest = rest.slice(tag[1].length);
  }
  while (rest) {
    const attr = /^\[\s*([\w-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]*))\s*)?\]/.exec(rest);
    if (attr) {
      parsed.attrs.push({name: attr[1].toLowerCase(), value: attr[2] ?? attr[3] ?? attr[4] ?? null});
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
    throw new Error(`unsupported selector fragment near: ${rest} (in ${textValue})`);
  }
  return parsed;
}

function parseSelector(selector) {
  return splitGroups(String(selector)).map(group => splitDescendant(group).map(parseCompound));
}

function matchesCompound(el, compound) {
  if (compound.tag && el.localName !== compound.tag) return false;
  for (const {name, value} of compound.attrs) {
    if (!el.hasAttribute(name)) return false;
    if (value !== null && el.getAttribute(name) !== value) return false;
  }
  if (compound.classes.length) {
    const actual = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    for (const cls of compound.classes) if (!actual.includes(cls)) return false;
  }
  for (const pseudo of compound.pseudo) {
    if (pseudo === 'disabled') {
      if (!el.disabled) return false;
    } else {
      throw new Error(`unsupported pseudo-class :${pseudo}`);
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  return parseSelector(selector).some(parts => {
    const last = parts.length - 1;
    if (!matchesCompound(el, parts[last])) return false;
    let remaining = last - 1;
    for (let node = el.parentElement; node && remaining >= 0; node = node.parentElement) {
      if (matchesCompound(node, parts[remaining])) remaining -= 1;
    }
    return remaining < 0;
  });
}

// ---------------------------------------------------------------------------
// fake DOM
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

  insertBefore(node, reference) {
    if (reference === null || reference === undefined) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = this.childNodes.indexOf(reference);
    if (index === -1) throw new Error('insertBefore: reference node is not a child');
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    node._syncConnected();
    this.ownerDocument._mutated({type: 'childList', target: this});
    return node;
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

  get nextElementSibling() {
    for (let node = this.nextSibling; node; node = node.nextSibling) {
      if (node instanceof FakeElement) return node;
    }
    return null;
  }

  get children() {
    return this.childNodes.filter(child => child instanceof FakeElement);
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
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
      }
      out.push(...child._flatChildren());
    }
    return out;
  }
}

class FakeText extends FakeNode {
  constructor(doc, value) {
    super(doc, '#text');
    this._text = String(value);
  }
}

class FakeElement extends FakeNode {
  constructor(doc, tag) {
    super(doc, tag);
    this.localName = String(tag).toLowerCase();
    this.shadowRoot = null;
    this.style = new Proxy({cssText: ''}, {
      set: (target, key, value) => {
        if (key === 'cssText') {
          for (const existing of Object.keys(target)) if (existing !== 'cssText') delete target[existing];
          target.cssText = String(value);
          for (const declaration of String(value).split(';')) {
            const index = declaration.indexOf(':');
            if (index < 1) continue;
            target[declaration.slice(0, index).trim()] = declaration.slice(index + 1).trim();
          }
        } else {
          target[key] = value;
          target.cssText = Object.keys(target)
            .filter(name => name !== 'cssText')
            .map(name => `${name}:${target[name]}`)
            .join(';');
        }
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

  set className(value) {
    this.setAttribute('class', value);
  }

  get className() {
    return this.getAttribute('class') || '';
  }

  get classList() {
    const element = this;
    const current = () => (element.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    const write = list => element.setAttribute('class', list.join(' '));
    return {
      contains: name => current().includes(name),
      add: (...names) => write([...new Set([...current(), ...names])]),
      remove: (...names) => write(current().filter(name => !names.includes(name))),
      toggle: (name, force) => {
        const has = current().includes(name);
        const next = force === undefined ? !has : !!force;
        if (next && !has) write([...current(), name]);
        if (!next && has) write(current().filter(item => item !== name));
        return next;
      },
    };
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
    // The fake's querySelectorAll only sees nodes stored in childNodes; the production
    // workbench keeps style/panel/status/... in distinct fields and appends them last, so
    // every shadow append is mirrored here. Nothing else races with it: the workbench only
    // ever appends its own remembered nodes, never re-appends them.
    root.append = (...nodes) => {
      FakeNode.prototype.append.apply(root, nodes);
    };
    this.shadowRoot = root;
    this.shadowMode = init?.mode || 'open';
    return root;
  }

  getBoundingClientRect() {
    return {width: this._box.width, height: this._box.height, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0};
  }

  focus(options) {
    this.ownerDocument.focusCalls.push({element: this, options});
  }

  scrollIntoView(options) {
    this.ownerDocument.scrollCalls.push({element: this, options});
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
    this.isTrusted = init.isTrusted === true;
    this.defaultPrevented = false;
    this.target = init.target || null;
    this.currentTarget = null;
  }

  preventDefault() {
    this.defaultPrevented = true;
  }

  stopPropagation() {}
}

const queryMixin = {
  matches(selector) {
    return matchesSelector(this, selector);
  },

  closest(selector) {
    for (let node = this; node instanceof FakeElement; node = node.parentElement) {
      if (matchesSelector(node, selector)) return node;
    }
    return null;
  },

  querySelectorAll(selector) {
    // Real querySelectorAll returns a plain Array; production uses [...nodeList].filter().
    // Resolve the overridden method explicitly so the returned array is a genuine Array.
    const results = [];
    for (const node of this._flatChildren()) {
      if (results.includes(node)) continue;
      if (matchesSelector(node, selector)) results.push(node);
    }
    return Array.prototype.slice.call(results);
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
    this.focusCalls = [];
    this.scrollCalls = [];
    this.styles = new Map();
    this.styleQueries = [];
    this.mutations = [];
    this.createdElements = [];
    this.observers = new Set();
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

  createTextNode(value) {
    return new FakeText(this, value);
  }

  getComputedStyle(el) {
    this.styleQueries.push(el);
    const computed = {};
    const chain = [];
    for (let node = el instanceof FakeElement ? el : null; node; node = node.parentElement) chain.push(node);
    chain.reverse();
    for (const node of chain) {
      for (const [key, value] of Object.entries(this.styles.get(node) || {})) computed[key] = String(value);
    }
    for (const node of chain) {
      for (const key of Object.keys(node.style || {})) {
        const value = node.style[key];
        if (key === 'cssText' || value === undefined || value === null) continue;
        computed[key] = String(value);
      }
    }
    return new Proxy(computed, {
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
    for (const observer of this.observers) observer.queue(record);
  }
}

Object.assign(FakeDocument.prototype, queryMixin);
Object.assign(FakeElement.prototype, queryMixin);

class FakeMutationObserver {
  constructor(clock, callback) {
    this.clock = clock;
    this.callback = callback;
    this.records = [];
    this.target = null;
    this.options = null;
    this.active = true;
    this.scheduled = false;
    this.callCount = 0;
    this.batchSizes = [];
  }

  observe(target, options) {
    this.target = target;
    this.options = options || {};
    (target.ownerDocument || target).observers.add(this);
  }

  queue(record) {
    if (!this.active || !this.target) return;
    if (record.target !== this.target &&
        (!this.options.subtree || !this.target.contains(record.target))) return;
    const filter = this.options.attributeFilter;
    if (record.type === 'attributes') {
      if (!this.options.attributes) return;
      if (Array.isArray(filter) && !filter.includes(record.attributeName)) return;
    }
    if (record.type === 'childList' && !this.options.childList) return;
    if (record.type === 'characterData' && !this.options.characterData) return;
    this.records.push(record);
    if (this.scheduled) return;
    this.scheduled = true;
    this.clock.microtask(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  flush() {
    if (!this.active || this.records.length === 0) return;
    const batch = this.records;
    this.records = [];
    this.callCount += 1;
    this.batchSizes.push(batch.length);
    this.callback(batch, this);
  }

  disconnect() {
    this.active = false;
    this.records = [];
    if (this.target) (this.target.ownerDocument || this.target).observers.delete(this);
  }
}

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
    this.flushing = (async () => {
      while (this.microtasks.length) {
        for (const fn of this.microtasks.splice(0)) fn();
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

  get pendingIntervals() {
    return [...this.timers.values()].filter(timer => timer.interval).length;
  }
}

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function makeHarness({origin = ORIGIN, pathname = '/app', search = '', topIsSelf = true, readyState = 'complete'} = {}) {
  const clock = new FakeClock();
  const document = new FakeDocument();
  document.readyState = readyState;
  const location = {origin, pathname, search, href: `${origin}${pathname}${search}`};
  const context = {};

  const window = {
    __proto__: context,
    __geminiAutoAllowV1: {mode: 'manual'},
    document,
    location,
    get top() {
      return topIsSelf ? window : {name: 'top-different'};
    },
    getComputedStyle: el => document.getComputedStyle(el),
    MutationObserver: function MutationObserver(callback) {
      return new FakeMutationObserver(clock, callback);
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
    // The fake DOM lives in this (host) realm. Passing the host realm's intrinsics into the
    // vm context keeps `Array.isArray`, `switch (typeof node.disabled)` and similar checks
    // consistent between the two realms: without them a production boolean would be a
    // vm-realm boolean and JSON.stringify/typeof would disagree. `Array.isArray` itself is
    // realm independent, so the injected values still behave like the platform's.
    Object,
    Array,
    Boolean,
    Number,
    String,
    Math,
    JSON,
    Error,
    Promise,
    WeakSet,
    Set,
    Map,
    Date,
  };
  Object.assign(context, sandbox);
  const vmContext = vm.createContext(sandbox);

  return {
    clock,
    document,
    location,
    window: sandbox.window,
    context: vmContext,
    load() {
      vm.runInContext(SOURCE, vmContext, {filename: SOURCE_PATH});
      return this;
    },
    get api() {
      return sandbox.window.__geminiWorkbenchV1;
    },
    setRoute(nextPath, nextSearch = '') {
      location.pathname = nextPath;
      location.search = nextSearch;
      location.href = `${origin}${nextPath}${nextSearch}`;
    },
  };
}

const el = (h, tag, props = {}) => {
  const node = h.document.createElement(tag);
  if (props.class) node.setAttribute('class', props.class);
  if (props.text !== undefined) node.textContent = props.text;
  for (const [name, value] of Object.entries(props.attrs || {})) node.setAttribute(name, value);
  if (props.style) h.document.styles.set(node, props.style);
  return node;
};

// Real-structure fixture: .input-area-container > input-area-v2 (editor, stop, model).
function makeShell(h, {editor = true} = {}) {
  const container = el(h, 'div', {class: 'input-area-container'});
  const area = el(h, 'input-area-v2');
  const wrapper = el(h, 'div', {class: 'text-input-field with-toolbox-drawer'});
  const rich = el(h, 'rich-textarea');
  const editable = el(h, 'div', {class: 'ql-editor', attrs: {role: 'textbox'}});
  const model = el(h, 'button', {class: 'mdc-button', attrs: {'data-test-id': 'bard-mode-menu-button'}, text: 'Hydrogen'});
  const modelHost = el(h, 'bard-mode-switcher');
  modelHost.append(model);
  if (editor) { rich.append(editable); wrapper.append(rich); }
  area.append(wrapper, modelHost);
  container.append(area);
  h.document.documentElement.append(container);
  return {container, area, wrapper, editor: editor ? editable : null, model, modelHost};
}

function makeChatWindow(h, {task = true} = {}) {
  const chat = el(h, 'chat-window', {class: task ? 'is-remy-mode' : ''});
  h.document.documentElement.append(chat);
  return chat;
}

function makeStop(h, shell) {
  const stop = el(h, 'button', {attrs: {'aria-label': 'Stop response'}});
  shell.area.append(stop);
  return stop;
}

function makeResponse(h, {copy = true, text = 'answer body'} = {}) {
  const response = el(h, 'model-response');
  response.append(el(h, 'p', {text}));
  let copyButton = null;
  if (copy) {
    const host = el(h, 'copy-button');
    copyButton = el(h, 'button', {attrs: {'aria-label': 'Copy'}});
    host.append(copyButton);
    response.append(host);
  }
  h.document.documentElement.append(response);
  return {response, copyButton};
}

function makePlan(h) {
  const plan = el(h, 'button', {class: 'remy-plan-pill', text: 'Task'});
  h.document.documentElement.append(plan);
  return plan;
}

function makeCard(h, {labels = ['Allow', "Don't allow"], disabled = false, inert = false, ariaHidden = false, display} = {}) {
  const card = el(h, CARD_TAG);
  const group = el(h, 'div', {class: 'button-group'});
  const [primaryLabel, ...rest] = labels;
  const build = (lab, position) => {
    const gemButton = el(h, 'gem-button', {class: position === 'primary' ? 'primary-button' : 'secondary-button'});
    const button = el(h, 'button', {text: lab});
    button.disabled = disabled;
    gemButton.append(button);
    group.append(gemButton);
    return button;
  };
  const primaryButton = build(primaryLabel ?? '', 'primary');
  for (const lab of rest) build(lab, 'secondary');
  const banner = el(h, 'gem-banner', {class: 'remy-confirmation-card-v2'});
  banner.append(group);
  card.append(banner);
  if (inert) card.setAttribute('inert', '');
  if (ariaHidden) card.setAttribute('aria-hidden', 'true');
  if (display) h.document.styles.set(card, {display});
  h.document.documentElement.append(card);
  return {card, primaryButton};
}

function findAllHosts(h) {
  return h.document.createdElements.filter(node => node.getAttribute('id') === HOST_ID);
}

function findHost(h) {
  return findAllHosts(h)[0] || null;
}

function shadow(h) {
  const host = findHost(h);
  assert.ok(host, 'workbench host exists');
  assert.ok(host.shadowRoot, 'workbench host has a shadow root');
  return host.shadowRoot;
}

function part(h, role) {
  const node = shadow(h).querySelector(`[data-role="${role}"]`);
  assert.ok(node, `shadow part ${role} exists`);
  return node;
}

function button(h, action) {
  const node = shadow(h).querySelector(`button[data-action="${action}"]`);
  assert.ok(node, `action button ${action} exists`);
  return node;
}

function click(h, action, {isTrusted = true} = {}) {
  button(h, action).dispatchEvent(new FakeEvent('click', {isTrusted}));
}

async function setup(options = {}, build = shell => shell) {
  const h = makeHarness(options);
  const fixture = makeShell(h, {editor: options.editor !== false});
  h.load();
  await h.clock.advance(0);
  const extra = build(fixture, h) || {};
  await h.clock.advance(0);
  return {h, ...fixture, ...extra};
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

if (process.env.GEMINI_V2_FIXTURE !== '1') {
test('source keeps the pinned contract and avoids forbidden side effects', () => {
  const code = stripComments(SOURCE);
  assert.match(code, /https:\/\/gemini\.google\.com/);
  assert.match(code, /window\.top !== window/);
  assert.match(code, /__geminiWorkbenchV1/);
  assert.match(code, /attachShadow\(\{mode: 'closed'\}\)/);
  assert.match(code, /input-area-v2/);
  assert.match(code, /\[data-test-id="bard-mode-menu-button"\]/);
  assert.match(code, /input-area-v2 button\[aria-label="Stop response"\]/);
  assert.match(code, /remy-confirmation-card-v2/);
  assert.match(code, /gem-button\.primary-button button/);
  assert.match(code, /button\.remy-plan-pill/);
  assert.match(code, /model-response/);
  assert.match(code, /copy-button button/);
  assert.match(code, /chat-window/);
  assert.match(code, /is-remy-mode/);
  // nothing that would send, store, or observe keystrokes globally
  assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB|document\.cookie/);
  assert.doesNotMatch(code, /fetch\(|XMLHttpRequest|WebSocket|navigator\.sendBeacon/);
  assert.doesNotMatch(code, /insertText|execCommand|setRangeText|\.value\s*=/);
  assert.doesNotMatch(code, /addEventListener\(\s*['"]keydown/);
  assert.doesNotMatch(code, /sendKeys|dispatchKeyEvent|submit\(/);
  assert.doesNotMatch(code, /console\.(log|info|debug|warn|error)/);
  assert.doesNotMatch(code, /High'\)|Standard/);
});

test('mounts one host with a closed shadow root right before input-area-v2', async () => {
  const {h} = await setup();
  const hosts = findAllHosts(h);
  assert.equal(hosts.length, 1, 'exactly one host');
  const host = hosts[0];
  assert.equal(host.shadowMode, 'closed', 'shadow root is closed');
  assert.equal(host.parentElement.classList.contains('input-area-container'), true);
  assert.equal(host.nextElementSibling.localName, 'input-area-v2');
  // own block layout, native styles untouched
  assert.match(host.style.cssText, /display:block/);
  assert.match(host.style.cssText, /width:100%/);
  const native = h.document.documentElement.querySelector('input-area-v2');
  assert.equal(native.style.cssText, '', 'native input area style is not modified');
  assert.equal(native.getAttribute('style'), null);
});

test('refresh is idempotent: repeated passes keep one host and rewrite nothing', async () => {
  const {h} = await setup();
  const host = findHost(h);
  const snapshot = shadow(h).querySelectorAll('*').map(node => node.textContent).join('|');
  await h.clock.advance(3000);
  assert.equal(findAllHosts(h).length, 1);
  assert.equal(findHost(h), host);
  const siblings = host.parentElement.children.filter(child => child.getAttribute('id') === HOST_ID);
  assert.equal(siblings.length, 1, 'only one workbench host inside the input area container');
  assert.equal(shadow(h).querySelectorAll('*').map(node => node.textContent).join('|'), snapshot);
});

test('summary shows Task vs 对话 without forcing Chat', async () => {
  const a = await setup({}, (shell, h) => { makeChatWindow(h, {task: true}); });
  await a.h.clock.advance(1000);
  assert.equal(part(a.h, 'mode').textContent, 'Task');

  const b = await setup({}, (shell, h) => { makeChatWindow(h, {task: false}); });
  await b.h.clock.advance(1000);
  assert.equal(part(b.h, 'mode').textContent, '对话');

  const c = await setup();
  await c.h.clock.advance(1000);
  assert.equal(part(c.h, 'mode').textContent, '对话', 'missing chat-window falls back to 对话');
});

test('model, depth and approval chips report only verified facts', async () => {
  const {h, model} = await setup({}, (shell, h) => {
    makeChatWindow(h, {task: true});
    makeCard(h, {});
  });
  await h.clock.advance(1000);
  assert.equal(part(h, 'model').textContent, 'Hydrogen');
  assert.equal(part(h, 'depth').textContent, '未核验', 'no native mode menu => unverified');
  assert.equal(part(h, 'depth').getAttribute('data-depth'), 'unknown');
  assert.equal(part(h, 'approval').textContent, '手动确认');
  assert.equal(part(h, 'approval').getAttribute('data-approval'), 'manual');
  // the model chip reflects the live native label, not a cached copy
  model.textContent = 'Pro';
  await h.clock.advance(800);
  assert.equal(part(h, 'model').textContent, 'Pro');
});

test('depth is read only from an open native menu with a unique selected level', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeChatWindow(h, {task: true});
  });
  await h.clock.advance(1000);
  assert.equal(part(h, 'depth').textContent, '未核验');
  const menu = el(h, 'gem-menu');
  for (const value of ['High', 'Medium', 'Low']) {
    menu.append(el(h, 'gem-menu-item', {text: value,
      attrs: {role: 'menuitemradio', 'aria-checked': value === 'High' ? 'true' : 'false'}}));
  }
  h.document.documentElement.append(menu);
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '深度：高');
  assert.equal(part(h, 'depth').getAttribute('data-depth'), 'High');
  h.document.styles.set(menu, {display: 'none'});
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未核验');
  h.document.styles.delete(menu);
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '深度：高');
  menu.querySelectorAll('[role="menuitemradio"]')[1].setAttribute('aria-checked', 'true');
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未核验');
  menu.remove();
  const native = el(h, 'gem-menu', {attrs: {'data-test-id': 'gem-mode-menu'}});
  native.append(el(h, 'gem-menu-item', {text: 'Hydrogen', attrs: {role: 'menuitemradio', 'aria-checked': 'true'}}));
  h.document.documentElement.append(native);
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未提供深度入口');
});

test('chat depth can be verified only while its native submenu is visible', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeChatWindow(h, {task: false});
  });
  const menu = el(h, 'gem-menu');
  menu.append(el(h, 'gem-menu-item', {text: 'High', attrs: {role: 'menuitemradio', 'aria-checked': 'true'}}));
  menu.append(el(h, 'gem-menu-item', {text: 'Low', attrs: {role: 'menuitemradio', 'aria-checked': 'false'}}));
  h.document.documentElement.append(menu);
  await h.clock.advance(1000);
  assert.equal(part(h, 'depth').textContent, '深度：高');
  menu.remove();
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未核验');
});

test('status prefers pending cards, then stop, and never claims completion', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeStop(h, shell);
    makeCard(h, {});
  });
  await h.clock.advance(1000);
  assert.equal(part(h, 'status').textContent, '待确认 1项');
  assert.equal(findHost(h).getAttribute('data-status'), 'pending');

  // hide the card => the stop button becomes the reported state
  const card = h.document.documentElement.querySelector(CARD_TAG);
  card.remove();
  await h.clock.advance(800);
  assert.equal(part(h, 'status').textContent, '正在生成');
  assert.equal(findHost(h).getAttribute('data-status'), 'busy');

  // stop disappears => unknown, not "done"
  h.document.documentElement.querySelector('input-area-v2 button[aria-label="Stop response"]').remove();
  await h.clock.advance(800);
  assert.equal(part(h, 'status').textContent, '未检测到进行中的生成');
  assert.equal(findHost(h).getAttribute('data-status'), 'idle');
  const visible = shadow(h).querySelectorAll('*').map(node => node.textContent).join(' ');
  assert.doesNotMatch(visible, /完成|completed|done/i);
});

test('hidden, inert and disabled confirmation cards are ignored', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeCard(h, {disabled: true});
    makeCard(h, {inert: true});
    makeCard(h, {ariaHidden: true});
    makeCard(h, {display: 'none'});
  });
  await h.clock.advance(1000);
  assert.equal(part(h, 'status').textContent, '未检测到进行中的生成');
  assert.equal(button(h, 'pending').disabled, true);
  // and a non-Allow primary label is not counted either
  makeCard(h, {labels: ['Deny', 'Allow']});
  await h.clock.advance(800);
  assert.equal(button(h, 'pending').disabled, true);
});

test('pending counts actionable cards and only scrolls to the first one', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeCard(h, {disabled: true});
    makeCard(h, {labels: ['允许', '不允许']});
    makeCard(h, {});
  });
  await h.clock.advance(1000);
  assert.equal(part(h, 'status').textContent, '待确认 2项');
  assert.equal(button(h, 'pending').disabled, false);
  const clicksBefore = h.document.clicks.length;
  click(h, 'pending');
  assert.equal(h.document.clicks.length, clicksBefore, 'no native button is ever clicked');
  assert.equal(h.document.scrollCalls.length, 1);
  const firstEnabled = h.document.documentElement
    .querySelectorAll(CARD_TAG)
    .find(card => !card.querySelector('button').disabled && card.querySelector('button').textContent === '允许');
  assert.equal(h.document.scrollCalls[0].element, firstEnabled, 'scrolls to the first actionable card');
});

test('actions only run for trusted events', async () => {
  const {h, editor} = await setup({}, (shell, h) => {
    makeCard(h, {});
    makePlan(h);
    makeResponse(h);
  });
  await h.clock.advance(1000);
  const clicksBefore = h.document.clicks.length;
  for (const action of ['focus', 'model', 'plan', 'pending', 'reply', 'copy', 'stop']) {
    click(h, action, {isTrusted: false});
  }
  assert.equal(h.document.clicks.length, clicksBefore, 'no native click from untrusted events');
  assert.equal(h.document.focusCalls.length, 0, 'no focus from untrusted events');
  assert.equal(h.document.scrollCalls.length, 0, 'no scroll from untrusted events');

  click(h, 'focus');
  assert.equal(h.document.focusCalls.length, 1);
  assert.equal(h.document.focusCalls[0].element, editor, 'focuses the unique editor');
});

test('model and plan buttons open the native menus without selecting anything', async () => {
  const {h, model} = await setup({}, (shell, h) => {
    makePlan(h);
  });
  await h.clock.advance(1000);
  click(h, 'model');
  assert.deepEqual(h.document.clicks, [model]);
  assert.equal(h.document.clicks.length, 1, 'only the model menu button was clicked');
  const plan = h.document.documentElement.querySelector('button.remy-plan-pill');
  click(h, 'plan');
  assert.deepEqual(h.document.clicks, [model, plan]);
});

test('a child can restore pointer events under the native input gradient', async () => {
  const {h, container, model} = await setup();
  h.document.styles.set(container, {pointerEvents: 'none'});
  h.document.styles.set(model, {pointerEvents: 'auto'});
  await h.clock.advance(800);
  assert.equal(button(h, 'model').disabled, false);
  click(h, 'model');
  assert.deepEqual(h.document.clicks, [model]);
  h.document.styles.set(model, {pointerEvents: 'none'});
  await h.clock.advance(800);
  assert.equal(button(h, 'model').disabled, true);
});

test('missing native targets disable their action and explain why', async () => {
  const {h} = await setup({editor: false});
  h.document.querySelector(MODEL_SELECTOR).remove();
  await h.clock.advance(1000);
  for (const action of ['focus', 'model', 'plan', 'pending', 'reply', 'copy', 'stop']) {
    const node = button(h, action);
    const states = shadow(h).querySelectorAll('button')
      .map(b => b.getAttribute('data-action') + '=' + b.disabled).join(' ');
    assert.equal(node.disabled, true, `${action} disabled [${states}] own=${Object.prototype.hasOwnProperty.call(node, 'disabled')}`);
    assert.equal(button(h, action).getAttribute('aria-disabled'), 'true');
    assert.ok(button(h, action).title.length > 0, `${action} explains why`);
  }
  click(h, 'model');
  click(h, 'plan');
  click(h, 'stop');
  assert.equal(h.document.clicks.length, 0, 'disabled actions never reach the page');
  assert.equal(part(h, 'hint').textContent, '', 'disabled reasons stay in tooltips, not a permanent warning row');
});

test('stop action requires exactly one unique native stop button', async () => {
  let stop;
  const {h} = await setup({}, (shell, h) => {
    stop = makeStop(h, shell);
  });
  await h.clock.advance(1000);
  click(h, 'stop');
  assert.deepEqual(h.document.clicks, [stop]);

  // a second stop button makes the action ambiguous => disabled, nothing clicked
  const duplicate = el(h, 'button', {attrs: {'aria-label': 'Stop response'}});
  h.document.documentElement.querySelector('input-area-v2').append(duplicate);
  await h.clock.advance(800);
  assert.equal(button(h, 'stop').disabled, true);
  const before = h.document.clicks.length;
  click(h, 'stop');
  assert.equal(h.document.clicks.length, before);

  // a stop button outside input-area-v2 does not count as the native one
  duplicate.remove();
  await h.clock.advance(800);
  const stray = el(h, 'button', {attrs: {'aria-label': 'Stop response'}});
  h.document.documentElement.append(stray);
  await h.clock.advance(800);
  assert.equal(button(h, 'stop').disabled, false, 'stray stop outside the composer is ignored');
});

test('copy reuses the last response native copy and refuses while generating', async () => {
  const {h, copyButton} = await setup({}, (shell, h) => {
    const result = makeResponse(h, {text: 'final answer'});
    makeStop(h, shell);
    return result;
  });
  await h.clock.advance(1000);
  // generating: copy stays disabled
  assert.equal(button(h, 'copy').disabled, true);
  assert.match(button(h, 'copy').title, /生成/);
  click(h, 'copy');
  assert.equal(h.document.clicks.length, 0, 'nothing copied while still generating');

  // removing the stop button means generation finished => native copy is delegated
  h.document.documentElement.querySelector('input-area-v2 button[aria-label="Stop response"]').remove();
  await h.clock.advance(800);
  assert.equal(button(h, 'copy').disabled, false);
  click(h, 'copy');
  assert.deepEqual(h.document.clicks, [copyButton]);
  // no success claim in the UI
  const visible = shadow(h).querySelectorAll('*').map(node => node.textContent).join(' ');
  assert.doesNotMatch(visible, /已复制|copied/i);
});

test('copy targets the last response and fails closed on duplicate copy buttons', async () => {
  let latest;
  const {h} = await setup({}, (shell, h) => {
    makeResponse(h);
    latest = makeResponse(h);
  });
  await h.clock.advance(1000);
  assert.equal(button(h, 'copy').disabled, false);
  click(h, 'copy');
  assert.deepEqual(h.document.clicks, [latest.copyButton]);
  latest.response.querySelector('copy-button').append(el(h, 'button'));
  await h.clock.advance(800);
  assert.equal(button(h, 'copy').disabled, true);
});

test('duplicate or disabled stop controls never allow copying an in-flight response', async () => {
  const {h, area} = await setup({}, (shell, h) => {
    makeResponse(h);
    makeStop(h, shell);
    makeStop(h, shell);
  });
  await h.clock.advance(800);
  assert.equal(button(h, 'stop').disabled, true);
  assert.equal(button(h, 'copy').disabled, true);
  assert.equal(part(h, 'status').textContent, '正在生成');
  const stops = area.querySelectorAll('button[aria-label="Stop response"]');
  stops[1].remove();
  stops[0].disabled = true;
  stops[0].setAttribute('disabled', '');
  await h.clock.advance(800);
  assert.equal(button(h, 'stop').disabled, true);
  assert.equal(button(h, 'copy').disabled, true);
});

test('missing approval helper reports unknown rather than manual', async () => {
  const {h} = await setup();
  delete h.window.__geminiAutoAllowV1;
  await h.clock.advance(800);
  assert.equal(part(h, 'approval').textContent, '审批状态未核验');
});

test('model shortcut leaves an already open native menu open', async () => {
  const {h, model} = await setup();
  model.setAttribute('aria-expanded', 'true');
  click(h, 'model');
  assert.equal(h.document.clicks.length, 0);
});

test('reply action scrolls to the response without clicking', async () => {
  const {h, response} = await setup({}, (shell, h) => {
    return makeResponse(h);
  });
  await h.clock.advance(1000);
  click(h, 'reply');
  assert.equal(h.document.clicks.length, 0);
  assert.deepEqual(h.document.scrollCalls.map(call => call.element), [response]);
});

test('approval chip reflects the auto-allow module without touching it', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeCard(h, {});
  });
  await h.clock.advance(1000);
  assert.equal(part(h, 'approval').textContent, '手动确认');

  h.window.__geminiAutoAllowV1 = {get mode() { return 'auto'; }, dispose() {}};
  await h.clock.advance(800);
  assert.equal(part(h, 'approval').textContent, '自动允许已开启');
  assert.equal(part(h, 'approval').getAttribute('data-approval'), 'auto');
  assert.equal(h.document.clicks.length, 0, 'the workbench never approves anything itself');
});

test('draft is preserved and the editor is never modified', async () => {
  const {h, editor} = await setup({}, (shell, h) => {
    makeCard(h, {});
    makePlan(h);
  });
  editor.textContent = 'draft text that must survive';
  const dirties = h.document.mutations.length;
  await h.clock.advance(2000);
  click(h, 'focus');
  click(h, 'pending');
  click(h, 'reply');
  await h.clock.advance(1000);
  assert.equal(editor.textContent, 'draft text that must survive');
  const editorWrites = h.document.mutations.slice(dirties)
    .filter(record => record.target === editor || editor.contains(record.target));
  assert.equal(editorWrites.length, 0, 'the editor and its subtree stay untouched');
});

test('depth is never retained after a menu closes across route, model and mode changes', async () => {
  const {h, model} = await setup({}, (shell, h) => {
    makeChatWindow(h, {task: true});
  });
  const menu = el(h, 'gem-menu');
  menu.append(el(h, 'gem-menu-item', {text: 'High', attrs: {role: 'menuitemradio', 'aria-checked': 'true'}}));
  menu.append(el(h, 'gem-menu-item', {text: 'Low', attrs: {role: 'menuitemradio', 'aria-checked': 'false'}}));
  h.document.documentElement.append(menu);
  await h.clock.advance(1000);
  assert.equal(part(h, 'depth').textContent, '深度：高');
  menu.remove();
  model.textContent = 'Pro';
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未核验');
  model.textContent = 'Hydrogen';
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未核验');
  h.document.documentElement.querySelector('chat-window').setAttribute('class', 'chat-mode');
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未核验');
  h.document.documentElement.querySelector('chat-window').setAttribute('class', 'is-remy-mode');
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未核验');
  h.setRoute('/app/other', '?c=2');
  await h.clock.advance(800);
  assert.equal(part(h, 'depth').textContent, '未核验');
});

test('the workbench never opens native menus on its own', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeChatWindow(h, {task: true});
    makePlan(h);
    makeResponse(h);
  });
  await h.clock.advance(5000);
  assert.equal(h.document.clicks.length, 0, 'no native control is clicked without a trusted user action');
});

test('mount survives an input area replacement (mount replacement)', async () => {
  const {h, container} = await setup();
  const host = findHost(h);
  container.remove();
  await h.clock.advance(800);
  assert.equal(host.isConnected, false, 'host left the page with its parent');

  const next = el(h, 'div', {class: 'input-area-container'});
  const area = el(h, 'input-area-v2');
  next.append(area);
  h.document.documentElement.append(next);
  await h.clock.advance(800);
  assert.equal(findHost(h), host, 'the same host element is reused');
  assert.equal(host.parentElement, next);
  assert.equal(host.nextElementSibling, area);
  assert.equal(findAllHosts(h).length, 1);
});

test('no self-feeding mutation loop', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeCard(h, {});
    makeChatWindow(h, {task: true});
  });
  const observer = [...h.document.observers][0];
  assert.ok(observer, 'an observer is registered');
  const calls = observer.callCount;
  const timerFireCount = h.clock.microtaskCount;
  await h.clock.advance(3000);
  assert.equal(observer.callCount, calls, 'a steady DOM never wakes the observer');
  assert.equal(h.clock.microtaskCount, timerFireCount, 'no mutation microtasks while idle');
  assert.equal(h.clock.pendingIntervals, 1, 'one low-frequency reconcile timer');

  // foreign churn wakes it, but the panel's own writes do not re-enter
  const before = h.document.mutations.length;
  h.document.documentElement.querySelector('chat-window').setAttribute('class', 'is-remy-mode busy');
  await h.clock.advance(800);
  const ownWrites = h.document.mutations.slice(before)
    .filter(record => record.type === 'attributes' && record.target === findHost(h));
  assert.equal(ownWrites.length, 0, 'the host attributes are not rewritten on churn');
  const callsAfter = observer.callCount;
  await h.clock.advance(2000);
  assert.equal(observer.callCount, callsAfter, 'settled again, no further observer calls');
});

test('dispose removes host, timers, listeners and the global hook', async () => {
  const {h, editor} = await setup({}, (shell, h) => {
    makeCard(h, {});
  });
  await h.clock.advance(0);
  const api = h.api;
  const host = findHost(h);
  assert.ok(api);
  assert.equal(api.mounted, true);
  api.dispose();

  assert.equal(h.window.__geminiWorkbenchV1, undefined, 'global hook removed');
  assert.equal(host.isConnected, false, 'host removed');
  assert.equal(h.document.observers.size, 0, 'observer disconnected');
  assert.equal(h.clock.pendingIntervals, 0, 'interval cleared');
  assert.equal(h.clock.pendingTimeouts, 0, 'no pending settle timer');

  // later churn must not resurrect anything
  makeCard(h, {});
  makePlan(h);
  await h.clock.advance(5000);
  assert.equal(host.isConnected, false);
  assert.equal(findAllHosts(h).length, 1);
  assert.equal(h.document.clicks.length, 0);
  editor.textContent = 'x';
  assert.equal(editor.textContent, 'x');
});

test('re-injection is idempotent', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeCard(h, {});
  });
  const first = h.api;
  vm.runInContext(SOURCE, h.context, {filename: SOURCE_PATH});
  vm.runInContext(SOURCE, h.context, {filename: SOURCE_PATH});
  assert.equal(h.api, first, 'singleton instance survives');
  assert.equal(findAllHosts(h).length, 1, 'only one host');
  assert.equal(h.document.observers.size, 1, 'only one observer');
  assert.equal(h.clock.pendingIntervals, 1, 'only one reconcile timer');
});

test('wrong origin or a subframe installs nothing', async () => {
  const foreign = makeHarness({origin: 'https://example.com'});
  makeShell(foreign);
  foreign.load();
  await foreign.clock.advance(1000);
  assert.equal(foreign.window.__geminiWorkbenchV1, undefined);
  assert.equal(findHost(foreign), null);

  const sub = makeHarness({topIsSelf: false});
  makeShell(sub);
  sub.load();
  await sub.clock.advance(1000);
  assert.equal(sub.window.__geminiWorkbenchV1, undefined);
  assert.equal(findHost(sub), null);
});

test('mount waits for DOMContentLoaded while the document is loading', async () => {
  const h = makeHarness({readyState: 'loading'});
  makeShell(h);
  h.load();
  assert.equal(findHost(h), null);
  h.document.readyState = 'interactive';
  h.document.dispatchEvent(new FakeEvent('DOMContentLoaded'));
  await h.clock.advance(0);
  assert.ok(findHost(h));
  assert.equal(findHost(h).isConnected, true);
});

test('panel is accessible: polite status, aria labels, inherited colours', async () => {
  const {h} = await setup({}, (shell, h) => {
    makeCard(h, {});
    makeStop(h, shell);
  });
  await h.clock.advance(1000);
  const live = shadow(h).querySelector('[role="status"]');
  assert.ok(live, 'a role=status region exists');
  assert.equal(live.getAttribute('aria-live'), 'polite');
  assert.match(live.textContent, /待确认 1项/);
  const toolbar = shadow(h).querySelector('[role="toolbar"]');
  assert.ok(toolbar, 'the controls are a labelled toolbar');
  assert.ok(toolbar.getAttribute('aria-label'));
  for (const action of ['focus', 'model', 'plan', 'pending', 'reply', 'copy', 'stop']) {
    assert.ok(button(h, action).getAttribute('aria-label'), `${action} has an aria-label`);
  }
  const css = shadow(h).querySelector('style').textContent;
  assert.match(css, /color:inherit/);
  assert.match(css, /color-scheme:light dark/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /@media\(max-width:560px\)/, 'compact two-line layout on narrow widths');
  assert.doesNotMatch(css, /position:\s*(fixed|sticky|absolute)/i);
});

test('New task sits after New chat and uses only a clean native agent deep link', async () => {
  let anchor;
  const {h} = await setup({}, (shell, h) => {
    const list = el(h, 'mat-nav-list');
    anchor = el(h, 'gem-nav-list-item', {attrs: {'data-test-id': 'new-chat-button'}});
    anchor.append(el(h, 'a', {attrs: {href: '/u/2/app?prompt_text=do-not-copy&action=autosubmit'}}));
    list.append(anchor);
    h.document.documentElement.append(list);
  });
  await h.clock.advance(800);
  const host = h.document.querySelector('#gemini-new-task-v1');
  assert.ok(host);
  assert.equal(anchor.nextElementSibling, host);
  const link = host.shadowRoot.querySelector('a');
  assert.equal(link.getAttribute('href'), '/u/2/app?feature=agent');
  assert.equal(link.getAttribute('aria-label'), 'New task');
  assert.equal(h.document.clicks.length, 0, 'mounting never navigates');
  const event = new FakeEvent('click', {isTrusted: false});
  link.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  h.api.dispose();
  assert.equal(host.isConnected, false);
});

test('New task asks before leaving a draft or an active generation', async () => {
  const {h, editor, area} = await setup({}, (shell, h) => {
    const list = el(h, 'mat-nav-list');
    const anchor = el(h, 'gem-nav-list-item', {attrs: {'data-test-id': 'new-chat-button'}});
    anchor.append(el(h, 'a', {attrs: {href: '/app'}}));
    list.append(anchor); h.document.documentElement.append(list);
  });
  await h.clock.advance(800);
  const link = h.document.querySelector('#gemini-new-task-v1').shadowRoot.querySelector('a');
  let asked = 0;
  h.window.confirm = () => { asked++; return false; };
  editor.textContent = 'keep this draft';
  const cancel = new FakeEvent('click', {isTrusted: true});
  link.dispatchEvent(cancel);
  assert.equal(asked, 1);
  assert.equal(cancel.defaultPrevented, true);
  assert.equal(editor.textContent, 'keep this draft');
  editor.textContent = '';
  makeStop(h, {area});
  const active = new FakeEvent('click', {isTrusted: true});
  link.dispatchEvent(active);
  assert.equal(asked, 2);
  assert.equal(active.defaultPrevented, true);
  area.querySelector('button[aria-label="Stop response"]').remove();
  const idle = new FakeEvent('click', {isTrusted: true});
  link.dispatchEvent(idle);
  assert.equal(asked, 2, 'idle navigation needs no extra click');
  assert.equal(idle.defaultPrevented, false);
});
}
if (process.env.GEMINI_V2_FIXTURE === '1') {
  module.exports = {makeHarness, makeShell, makeChatWindow, makeStop, makeResponse, makePlan, makeCard, el, FakeEvent};
}
