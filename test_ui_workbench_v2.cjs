'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.GEMINI_V2_FIXTURE = '1';
const {makeHarness, makeShell, makeStop, makeResponse, makePlan, makeCard, el, FakeEvent} = require('./test_ui_workbench.cjs');
delete process.env.GEMINI_V2_FIXTURE;
const source = fs.readFileSync(path.join(__dirname, 'ui_workbench_v2.js'), 'utf8');

const QUOTA_HOST_ID = 'gemini-usage-v2';

async function setup(build, options) {
  const h = makeHarness(options);
  const shell = makeShell(h);
  if (build) build(h, shell);
  h.load(); await h.clock.advance(800);
  const host = h.document.querySelector('#gemini-ui-workbench-v1');
  return {h, shell, host, root: host.shadowRoot};
}
const button = (root, action) => root.querySelector(`[data-action="${action}"]`);
const click = (root, action, trusted = true) => button(root, action).dispatchEvent(new FakeEvent('click', {isTrusted: trusted}));

// ---------------------------------------------------------------------------
// Quota snapshot fixtures.
//
// The harness fake document has no HTML parser (element.innerHTML stays plain text),
// so the native Usage page markup is built node by node. The shape mirrors what
// ui_workbench_v2.observeQuota() walks:
//   usage page > [data-testid="usage-updated"]
//   usage page > block > [strong "Current usage", strong "42% used"], span "Resets at 3:00 PM"
//   usage page > block > [strong "Weekly limit",  strong "17% used"], span "Resets on Mon"
// ---------------------------------------------------------------------------

function usageBlock(h, title, percentText, resetText) {
  const block = el(h, 'div', {class: 'usage-block'});
  const head = el(h, 'div', {class: 'usage-head'});
  head.append(el(h, 'strong', {text: title}));
  head.append(el(h, 'strong', {text: percentText}));
  block.append(head);
  block.append(el(h, 'span', {text: resetText}));
  return block;
}

function makeUsage(h, {scope = '/u/0', updated = 'Updated just now', current = '42% used', weekly = '17% used',
  currentReset = 'Resets at 3:00 PM', weeklyReset = 'Resets on Mon', currentTitle = 'Current usage',
  weeklyTitle = 'Weekly limit', markers = 1, blocks = true} = {}) {
  const page = el(h, 'div', {class: 'usage-page'});
  for (let index = 0; index < markers; index += 1) {
    page.append(el(h, 'span', {text: updated, attrs: {'data-testid': 'usage-updated'}}));
  }
  if (blocks) {
    page.append(usageBlock(h, currentTitle, current, currentReset));
    page.append(usageBlock(h, weeklyTitle, weekly, weeklyReset));
  }
  h.document.documentElement.append(page);
  h.setRoute(`${scope}/usage`);
  return page;
}

// Production anchors the pill in `input-area-v2 .leading-actions-wrapper` and hides it
// when the composer is narrower than 480px.
function attachQuotaAnchor(h, shell, {width = 720} = {}) {
  const leading = el(h, 'div', {class: 'leading-actions-wrapper'});
  shell.area.append(leading);
  h.document.styles.set(shell.area, {width: `${width}px`});
  shell.area._box.width = width;
  return leading;
}

function quotaHost(h) {
  return h.document.createdElements.find(node => node.getAttribute('id') === QUOTA_HOST_ID && node.isConnected) || null;
}

function quotaParts(h) {
  const host = quotaHost(h);
  assert.ok(host, `${QUOTA_HOST_ID} is mounted`);
  const trigger = host.shadowRoot.querySelector('button');
  assert.ok(trigger, 'quota trigger exists');
  const spans = trigger.querySelectorAll('span');
  const cur = spans.find(node => (node.getAttribute('class') || '') === '' && node.children.length === 0);
  const week = spans.find(node => (node.getAttribute('class') || '') === 'weekly');
  const card = host.shadowRoot.querySelector('[role="dialog"]');
  assert.ok(card, 'quota detail card exists');
  const blocks = card.querySelectorAll('section');
  // section > .head (span title, span percent) | .bar > .bar-fill | .reset
  const blockFor = title => {
    const block = blocks.find(node => node.textContent.includes(title));
    assert.ok(block, `${title} block exists`);
    const head = block.children[0];
    return {block, pct: head.children[1], bar: block.querySelector('[role="progressbar"]'), reset: block.children[2]};
  };
  return {host, trigger, card, cur, week, current: blockFor('Current usage'), weekly: blockFor('Weekly limit')};
}

async function withUsage(options, buildOptions) {
  const h = makeHarness();
  const shell = makeShell(h);
  const leading = attachQuotaAnchor(h, shell, buildOptions);
  h.context.Date = class extends Date { static now() { return h.clock.now; } };
  makeUsage(h, options);
  h.load();
  await h.clock.advance(800);
  // Loading the source always schedules a reconcile pass. Setting the route afterwards and
  // ticking the clock gives one deterministic pass per fixture (and starts the snapshot age
  // at a known point on the fake clock).
  h.setRoute(h.location.pathname);
  await h.clock.advance(800);
  return {h, shell, leading};
}

// The production code has no router hook: every reconcile pass is driven by the
// MutationObserver, the scroll listener or the 750ms interval. The harness fake document
// cannot emit a window-level event, so a route change is followed by a clock tick.
async function navigate(h, pathname, search = '') {
  h.setRoute(pathname, search);
  await h.clock.advance(800);
}

// ---------------------------------------------------------------------------

test('V2 idle has no repeated model/depth/approval buttons and is zero-height by CSS', async () => {
  const {h, host, root} = await setup();
  assert.equal(h.api.version, '2.2.1');
  assert.equal(h.api.state, 'idle');
  assert.equal(host.getAttribute('data-state'), 'idle');
  assert.equal(root.querySelector('.slot').hidden, true);
  assert.match(root.querySelector('style').textContent, /height:0!important/);
  for (const name of ['focus', 'model', 'stop']) assert.equal(button(root, name), null);
  assert.doesNotMatch(root.textContent, /未核验|Hydrogen|手动确认|未检测到/);
  assert.equal(h.document.clicks.length, 0);
});

test('same-document return retains values but a frozen native marker never extends TTL', async () => {
  const {h} = await withUsage({current: '19% used', weekly: '17% used'});
  const host = quotaHost(h);
  await h.clock.advance(10000);
  await navigate(h, '/u/0/app');
  h.document.querySelector('.usage-page').remove();
  assert.equal(quotaHost(h), host);
  assert.match(quotaParts(h).trigger.title, /19% \/ 17%/);
  await h.clock.advance(300000);
  assert.equal(h.api.quotaSource, 'unavailable'); assert.equal(quotaHost(h), null);
  const frozen = await withUsage(); await frozen.h.clock.advance(300000);
  assert.equal(frozen.h.api.quotaSource, 'unavailable'); assert.equal(quotaHost(frozen.h), null);
});

test('native update age reduces remaining TTL rather than resetting it at observation', async () => {
  const {h} = await withUsage({updated: 'Updated 4 min ago'});
  await navigate(h, '/u/0/app'); await h.clock.advance(61000);
  assert.equal(h.api.quotaSource, 'unavailable'); assert.equal(quotaHost(h), null);
});

test('pending has highest priority, counts only active Allow cards and never approves', async () => {
  let card;
  const {h, root} = await setup((h, shell) => {
    makeStop(h, shell); makeCard(h, {disabled: true});
    card = makeCard(h).card; makeCard(h, {inert: true});
  });
  assert.equal(h.api.state, 'pending');
  assert.equal(root.querySelector('[data-role="title"]').textContent, '待确认 1 项');
  assert.equal(button(root, 'pending').hidden, false);
  assert.equal(button(root, 'plan').hidden, true);
  click(root, 'pending', false); assert.equal(h.document.scrollCalls.length, 0);
  click(root, 'pending'); assert.equal(h.document.scrollCalls[0].element, card);
  assert.equal(h.document.clicks.length, 0);
});

test('busy shows only available task actions, no duplicate stop, then collapses', async () => {
  let stop, plan;
  const {h, root} = await setup((h, shell) => {
    stop = makeStop(h, shell); plan = makePlan(h); makeResponse(h);
  });
  assert.equal(h.api.state, 'busy');
  assert.equal(button(root, 'plan').hidden, false);
  assert.equal(button(root, 'reply').hidden, false);
  click(root, 'plan', false); assert.equal(h.document.clicks.length, 0);
  click(root, 'plan'); assert.equal(h.document.clicks[0], plan);
  assert.equal(button(root, 'stop'), null);
  stop.remove(); await h.clock.advance(800);
  assert.equal(h.api.state, 'idle');
});

test('no plan entry means no disabled placeholder', async () => {
  const {root} = await setup((h, shell) => makeStop(h, shell));
  assert.equal(button(root, 'plan').hidden, true);
  assert.equal(button(root, 'reply').hidden, true);
});

test('history capsule follows native back-to-bottom visibility and delegates latest copy', async () => {
  let bottom, latest;
  const {h, root} = await setup(h => {
    makeResponse(h); latest = makeResponse(h);
    bottom = el(h, 'button', {attrs: {'aria-label': 'Scroll to bottom'}});
    h.document.documentElement.append(bottom);
  });
  assert.equal(h.api.state, 'history');
  assert.equal(button(root, 'copy').hidden, false);
  click(root, 'copy', false); assert.equal(h.document.clicks.length, 0);
  click(root, 'copy'); assert.equal(h.document.clicks[0], latest.copyButton);
  click(root, 'bottom'); assert.equal(h.document.clicks[1], bottom);
  bottom.remove(); await h.clock.advance(800);
  assert.equal(h.api.state, 'idle');
});

test('stale history actions cannot copy during generation or pending approvals', async () => {
  const {h, shell, root} = await setup(h => {
    makeResponse(h);
    h.document.documentElement.append(el(h, 'button', {attrs: {'aria-label': 'Scroll to bottom'}}));
  });
  makeStop(h, shell); click(root, 'copy');
  assert.equal(h.document.clicks.length, 0);
});

test('New task retains account prefix and protects drafts; dispose cleans both nodes', async () => {
  const {h, shell} = await setup(h => {
    const item = el(h, 'gem-nav-list-item', {attrs: {'data-test-id': 'new-chat-button'}});
    item.append(el(h, 'a', {attrs: {href: '/u/3/app?prompt_text=never-copy'}}));
    h.document.documentElement.append(item);
  });
  const item = h.document.querySelector('[data-test-id="new-chat-button"]');
  const nav = h.document.querySelector('#gemini-new-task-v1');
  assert.equal(item.nextElementSibling, nav);
  const link = nav.shadowRoot.querySelector('a');
  assert.equal(link.getAttribute('href'), '/u/3/app?feature=agent');
  shell.editor.textContent = 'draft';
  h.window.confirm = () => false;
  const e = new FakeEvent('click', {isTrusted: true}); link.dispatchEvent(e);
  assert.equal(e.defaultPrevented, true); assert.equal(shell.editor.textContent, 'draft');
  h.api.dispose();
  assert.equal(nav.isConnected, false);
  assert.equal(h.window.__geminiWorkbenchV1, undefined);
  assert.equal(h.clock.pendingIntervals, 0);
  assert.equal(h.document.observers.size, 0);
});

test('New task anchors on the 1.26 sidebar link when the data-test-id is gone', async () => {
  const {h} = await setup(h => {
    const nav = el(h, 'bard-sidenav');
    nav.append(el(h, 'a', {attrs: {href: '/u/3/app', 'aria-label': 'New chat'}}));
    // Conversation links share the prefix but must never be used as the anchor.
    nav.append(el(h, 'a', {attrs: {href: '/u/3/app/deadbeef'}}));
    h.document.documentElement.append(nav);
  });
  const link = h.document.querySelector('bard-sidenav a[href="/u/3/app"]');
  const nav = h.document.querySelector('#gemini-new-task-v1');
  assert.equal(link.nextElementSibling, nav);
  assert.equal(nav.shadowRoot.querySelector('a').getAttribute('href'), '/u/3/app?feature=agent');
  assert.equal(h.document.querySelector('[data-test-id="new-chat-button"]'), null);
});

test('New task stays hidden when the sidebar entry cannot be resolved', async () => {
  const {h} = await setup(h => {
    const nav = el(h, 'bard-sidenav');
    nav.append(el(h, 'a', {attrs: {href: '/u/3/app/deadbeef'}}));
    h.document.documentElement.append(nav);
  });
  assert.equal(h.document.querySelector('#gemini-new-task-v1'), null);
});

test('V2 styling follows tokens and does not fake unconnected quota', async () => {
  const {h, root} = await setup();
  assert.equal(h.api.quotaSource, 'unavailable');
  assert.equal(root.querySelector('[data-role="quota"]'), null);
  assert.match(source, /blur\(18px\)/);
  assert.match(source, /light-dark\(/);
  assert.match(source, /prefers-contrast:more/);
  assert.match(source, /prefers-reduced-motion:reduce/);
  assert.doesNotMatch(source, /dashed|1px solid currentColor|XMLHttpRequest|localStorage|sessionStorage|console\./);
});

test('idle refresh does not produce self-feeding mutations or native clicks', async () => {
  const {h} = await setup();
  const obs = [...h.document.observers][0];
  const calls = obs.callCount;
  await h.clock.advance(3000);
  assert.equal(obs.callCount, calls);
  assert.equal(h.document.clicks.length, 0);
});

test('exact origin and top frame guards remain enforced', async () => {
  for (const options of [{origin: 'https://example.com'}, {topIsSelf: false}]) {
    const h = makeHarness(options); makeShell(h); h.load();
    assert.equal(h.api, undefined);
  }
});

test('upgrade disposes older workbench; same-version injection is idempotent', async () => {
  const h = makeHarness(); makeShell(h); let disposed = 0;
  h.window.__geminiWorkbenchV1 = {dispose() { disposed++; delete h.window.__geminiWorkbenchV1; }};
  h.load(); const api = h.api; h.load();
  assert.equal(disposed, 1); assert.equal(h.api, api);
  assert.equal(h.document.querySelectorAll('#gemini-ui-workbench-v1').length, 1);
});

// ---------------------------------------------------------------------------
// quota snapshot: native usage page -> composer pill
//
// Date.now is replaced in each quota VM context with its own fake clock.
// Native markup is built node by node (the fake document has no HTML parser).
// Capturing account clicks are dispatched on the document with an explicit target:
// the harness does not propagate DOM events through the capture/bubble phases.
// ---------------------------------------------------------------------------

test('quota snapshot is read from the native usage page and rendered in the composer', async () => {
  const {h, leading} = await withUsage();
  assert.equal(h.api.quotaSource, 'native-usage-page-snapshot');
  const parts = quotaParts(h);
  assert.equal(parts.cur.textContent, '42%');
  assert.equal(parts.week.textContent, '17%');
  assert.equal(parts.host.parentElement, leading, 'quota sits in the native leading-actions wrapper');
  assert.equal(parts.trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(parts.trigger.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(parts.trigger.getAttribute('aria-controls'), 'gemini-usage-detail');
  assert.equal(parts.host.shadowMode, 'closed', 'closed shadow root');
});

test('the snapshot detail keeps Current usage / Weekly limit headings, values, bars and resets', async () => {
  const {h} = await withUsage({current: '42% used', weekly: '17% used'});
  const parts = quotaParts(h);
  assert.deepEqual(parts.card.querySelectorAll('section').map(node => node.children[0].children[0].textContent),
    ['Current usage', 'Weekly limit']);
  assert.equal(parts.current.pct.textContent, '42% used');
  assert.equal(parts.weekly.pct.textContent, '17% used');
  assert.equal(parts.current.reset.textContent, 'Resets at 3:00 PM');
  assert.equal(parts.weekly.reset.textContent, 'Resets on Mon');
  assert.equal(parts.current.bar.getAttribute('role'), 'progressbar');
  assert.equal(parts.current.bar.getAttribute('aria-valuemin'), '0');
  assert.equal(parts.current.bar.getAttribute('aria-valuemax'), '100');
  assert.equal(parts.current.bar.getAttribute('aria-valuenow'), '42');
  assert.equal(parts.weekly.bar.getAttribute('aria-valuenow'), '17');
  assert.equal(parts.current.bar.getAttribute('aria-label'), 'Current usage');
  assert.equal(parts.weekly.bar.getAttribute('aria-label'), 'Weekly limit');
  assert.equal(parts.current.block.children[1].children[0].style.width, '42%');
  assert.equal(parts.weekly.block.children[1].children[0].style.width, '17%');
  // The fake document has no SVG namespace support, so the ring itself cannot be asserted
  // here; the numeric truth lives in aria-valuenow / .bar-fill width above.
  assert.equal(parts.card.getAttribute('role'), 'dialog');
  assert.equal(parts.card.getAttribute('popover'), 'auto');
  assert.match(parts.card.textContent, /来源：原生 Usage limits/);
  assert.match(parts.card.textContent, /非实时/);
  assert.match(parts.card.textContent, /5 分钟后隐藏/);
  assert.equal(parts.card.querySelector('a').getAttribute('href'), '/u/0/usage', 'usage link keeps the account scope');
  assert.match(parts.trigger.title, /42%/);
  assert.match(parts.trigger.title, /17%/);
  assert.match(parts.trigger.title, /Resets at 3:00 PM/);
  assert.match(parts.trigger.title, /Resets on Mon/);
});

test('quota snapshot values drive level, bars and reset text without inventing data', async () => {
  const {h} = await withUsage({current: '91% used', weekly: '12% used'});
  const parts = quotaParts(h);
  assert.equal(parts.host.getAttribute('data-level'), 'crit', '>=90% is critical');
  assert.equal(parts.current.block.getAttribute('data-level'), 'crit');
  assert.equal(parts.weekly.block.getAttribute('data-level'), 'normal');
  assert.equal(parts.current.bar.getAttribute('aria-valuenow'), '91');
  assert.match(parts.trigger.title, /91% \/ 12%/);
  assert.doesNotMatch(parts.card.textContent, /unknown|unknown%|0% used/);
});

test('quota warn threshold follows the larger of the two pools', async () => {
  const {h} = await withUsage({current: '10% used', weekly: '80% used'});
  const parts = quotaParts(h);
  assert.equal(parts.host.getAttribute('data-level'), 'warn');
  assert.equal(parts.weekly.block.getAttribute('data-level'), 'warn');
  assert.equal(parts.current.block.getAttribute('data-level'), 'normal');
});

test('an aged snapshot is backdated by its native "Updated N min ago" label', async () => {
  const {h} = await withUsage({updated: 'Updated 4 min ago'});
  assert.equal(h.api.quotaSource, 'native-usage-page-snapshot');
  assert.match(quotaParts(h).trigger.title, /4 分钟前/, 'the age comes from the native label, not from mount time');
});

test('a snapshot whose native age already reached the TTL is refused', async () => {
  const {h} = await withUsage({updated: 'Updated 5 min ago'});
  assert.equal(h.api.quotaSource, 'unavailable');
  assert.equal(quotaHost(h), null);
});

test('invalid, missing and ambiguous usage data never produce a snapshot', async () => {
  const cases = [
    {label: 'no update marker', options: {markers: 0}},
    {label: 'two update markers', options: {markers: 2}},
    {label: 'localized update age', options: {updated: 'Aktualisiert gerade eben'}},
    {label: 'unparsable update age', options: {updated: 'Updated recently'}},
    {label: 'percent above 100', options: {current: '140% used'}},
    {label: 'non-numeric percent', options: {current: 'lots% used'}},
    {label: 'missing Current usage heading', options: {currentTitle: 'Usage today'}},
    {label: 'missing Weekly limit heading', options: {weeklyTitle: 'Week'}},
    {label: 'missing reset text', options: {currentReset: 'Refreshes soon'}},
    {label: 'missing blocks', options: {blocks: false}},
  ];
  for (const {label, options} of cases) {
    const {h} = await withUsage(options);
    assert.equal(h.api.quotaSource, 'unavailable', label);
    assert.equal(quotaHost(h), null, label);
  }
});

test('the snapshot is only read on the usage route', async () => {
  const h = makeHarness();
  const shell = makeShell(h);
  attachQuotaAnchor(h, shell);
  const page = el(h, 'div', {class: 'usage-page'});
  page.append(el(h, 'span', {text: 'Updated just now', attrs: {'data-testid': 'usage-updated'}}));
  page.append(usageBlock(h, 'Current usage', '42% used', 'Resets at 3:00 PM'));
  page.append(usageBlock(h, 'Weekly limit', '17% used', 'Resets on Mon'));
  h.document.documentElement.append(page);
  h.setRoute('/app');
  h.load(); await h.clock.advance(800);
  assert.equal(h.api.quotaSource, 'unavailable');
  assert.equal(quotaHost(h), null);
});

test('accountScope invalidation drops the snapshot and moves the usage link', async () => {
  const {h} = await withUsage({scope: '/u/2'});
  assert.ok(quotaHost(h));
  assert.equal(h.api.quotaSource, 'native-usage-page-snapshot');
  assert.equal(quotaParts(h).card.querySelector('a').getAttribute('href'), '/u/2/usage');
  // switching accounts in the same document must never leak the previous account numbers
  h.setRoute('/u/3/usage');
  h.document.documentElement.querySelector('.usage-page').remove();
  h.document.documentElement.append(usageBlock(h, 'Current usage', '5% used', 'Resets at 4:00 PM'));
  await h.clock.advance(800);
  assert.equal(h.api.quotaSource, 'unavailable', 'a new scope cannot reuse the previous snapshot');
  assert.equal(quotaHost(h), null);
});

test('an account boundary click invalidates the cached snapshot', async () => {
  const {h} = await withUsage();
  assert.ok(quotaHost(h));
  const footer = el(h, 'div', {class: 'mavatar-footer-left'});
  h.document.documentElement.append(footer);
  // accountBoundary() calls clearQuota(). The usage page is still in the document here, so
  // the very next pass re-reads it: what must not happen is a snapshot carried over the
  // boundary, so removing the native page proves the cache was really dropped.
  h.document.dispatchEvent(new FakeEvent('click', {isTrusted: true, target: footer}));
  h.document.documentElement.querySelector('.usage-page').remove();
  await h.clock.advance(800);
  assert.equal(h.api.quotaSource, 'unavailable');
  assert.equal(quotaHost(h), null, 'no stale numbers after an account switch');
});

test('an account link keeps the next usage read on the new account scope', async () => {
  const {h} = await withUsage({scope: '/u/2'});
  const link = el(h, 'a', {attrs: {href: '/u/3/usage'}});
  h.document.documentElement.append(link);
  h.document.dispatchEvent(new FakeEvent('click', {isTrusted: true, target: link}));
  await h.clock.advance(800);
  // the new usage page has not loaded yet, so nothing may be shown from the old account
  assert.equal(quotaHost(h), null);
});

test('a narrow composer hides the quota pill instead of squeezing the editor', async () => {
  const {h, shell} = await withUsage({}, {width: 420});
  assert.equal(h.api.quotaSource, 'native-usage-page-snapshot', 'the snapshot was observed...');
  assert.equal(quotaHost(h), null, '...but a <480px composer keeps it hidden');
  shell.area._box.width = 720;
  h.document.styles.set(shell.area, {width: '720px'});
  shell.area.append(el(h, 'div', {class: 'churn'}));
  await h.clock.advance(800);
  assert.ok(quotaHost(h), 'widening the composer brings the same snapshot back');
  shell.area._box.width = 440;
  h.document.styles.set(shell.area, {width: '440px'});
  shell.area.append(el(h, 'div', {class: 'churn-2'}));
  await h.clock.advance(800);
  assert.equal(quotaHost(h), null, 'narrowing it again removes the pill');
});

test('quota popover opens only for trusted events on a fresh snapshot', async () => {
  const {h} = await withUsage();
  const parts = quotaParts(h);
  const opened = [];
  parts.card.showPopover = function showPopover() { opened.push('show'); };
  parts.card.hidePopover = function hidePopover() { opened.push('hide'); };
  parts.card.matches = () => false;
  for (const type of ['pointerenter', 'focus', 'click']) {
    parts.trigger.dispatchEvent(new FakeEvent(type, {isTrusted: false}));
  }
  assert.deepEqual(opened, [], 'untrusted events never open the popover');
  assert.equal(parts.trigger.getAttribute('aria-expanded'), 'false');
  parts.trigger.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  assert.deepEqual(opened, ['show']);
  assert.equal(parts.trigger.getAttribute('aria-expanded'), 'true');
  assert.match(String(parts.card.style.left), /px$/);
  assert.match(String(parts.card.style.top), /px$/);
  assert.equal(h.document.clicks.length, 0, 'the native page is never clicked');
});

test('quota popover state is never left expanded by a failed open', async () => {
  const {h} = await withUsage();
  const parts = quotaParts(h);
  delete parts.card.showPopover; // browser without the Popover API
  parts.card.matches = () => false;
  parts.trigger.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  assert.equal(parts.trigger.getAttribute('aria-expanded'), 'false', 'no fake expanded state without a real popover');
  assert.equal(h.document.clicks.length, 0);
});

test('the quota usage link is only followed for trusted clicks', async () => {
  const {h} = await withUsage();
  const link = quotaParts(h).card.querySelector('a');
  const fake = new FakeEvent('click', {isTrusted: false});
  link.dispatchEvent(fake);
  assert.equal(fake.defaultPrevented, true, 'untrusted navigation is cancelled');
  const real = new FakeEvent('click', {isTrusted: true});
  link.dispatchEvent(real);
  assert.equal(real.defaultPrevented, false, 'trusted navigation is left to the native router');
});

test('the quota sources are strictly read-only: same-origin GET /usage only, no storage or page clicks', async () => {
  const {h} = await withUsage();
  assert.equal(h.document.clicks.length, 0);
  assert.equal(h.document.focusCalls.length, 0);
  assert.equal(h.document.scrollCalls.length, 0);
  assert.match(source, /native-usage-page-snapshot/);
  assert.match(source, /same-origin-usage-ssr/);
  assert.match(source, /method:\s*'GET',\s*credentials:\s*'same-origin'/);
  assert.doesNotMatch(source, /document\.cookie|localStorage|sessionStorage|indexedDB|Authorization/);
  assert.doesNotMatch(source, /XMLHttpRequest|WebSocket|sendBeacon|method:\s*['"]POST/i);
});

test('dispose removes the quota pill, closes the popover and drops the snapshot', async () => {
  const {h} = await withUsage();
  const parts = quotaParts(h);
  let hidden = 0;
  parts.card.hidePopover = () => { hidden += 1; };
  parts.card.matches = () => true;
  h.api.dispose();
  assert.equal(hidden, 1, 'an open popover is closed on dispose');
  assert.equal(quotaHost(h), null);
  await h.clock.advance(10000);
  assert.equal(quotaHost(h), null, 'nothing is remounted after dispose');
  assert.equal(h.document.clicks.length, 0);
  assert.equal(h.clock.pendingIntervals, 0);
});


// ---------------------------------------------------------------------------
// V2.2.0: Same-origin read-only GET /usage SSR auto-fetch + polish
// ---------------------------------------------------------------------------

function makeSsrUsageHtml({fiveHourly = 0.28, weekly = 0.17583854,
  fiveReset = '2026-12-08T08:17:56.662966Z', weeklyReset = '2026-12-10T14:17:56.663034Z', escaped = true} = {}) {
  const payload = JSON.stringify({
    usage_limits: {
      rpcs: {
        getUsageInfo: {
          subscriptionTier: 'TIER1',
          pools: [
            {poolType: 'GXU_WEEKLY', percentageUsed: weekly, gxu: {windowRefreshesAt: weeklyReset}},
            {poolType: 'GXU_FIVE_HOURLY', percentageUsed: fiveHourly, gxu: {windowRefreshesAt: fiveReset}},
          ]
        }
      }
    }
  });
  return escaped
    ? `<script>AF_data="${payload.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}";</script>`
    : `<script>window.__DATA=${payload};</script>`;
}

test('auto-fetches same-origin GET /usage SSR on chat page without visiting /usage', async () => {
  const h = makeHarness();
  const shell = makeShell(h);
  attachQuotaAnchor(h, shell);
  h.context.Date = class extends Date { static now() { return h.clock.now; } };
  const calls = [];
  h.context.fetch = async (url, opts) => {
    calls.push({url, opts});
    return {ok: true, status: 200, text: async () => makeSsrUsageHtml()};
  };
  h.setRoute('/u/2/app/chat123');
  h.load();
  await h.clock.advance(800);
  await new Promise(r => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/u/2/usage');
  assert.equal(calls[0].opts.method, 'GET');
  assert.equal(calls[0].opts.credentials, 'same-origin');
  assert.equal(h.api.quotaSource, 'same-origin-usage-ssr');
  const parts = quotaParts(h);
  assert.equal(parts.cur.textContent, '28%');
  assert.equal(parts.week.textContent, '17%', 'uses Math.floor matching native 0.17583854 -> 17%');
  assert.match(parts.card.textContent, /来源：同源 Usage limits/);
  assert.match(parts.current.reset.textContent, /^Resets (at|on) /);
  assert.match(parts.weekly.reset.textContent, /^Resets (at|on) /);
});

test('failed or malformed /usage SSR fetch never fabricates numbers', async () => {
  for (const resp of [
    {ok: false, status: 500, text: async () => ''},
    {ok: true, status: 200, text: async () => '<html>no quota here</html>'},
    {ok: true, status: 200, text: async () => makeSsrUsageHtml({fiveHourly: 1.5})},
  ]) {
    const h = makeHarness();
    const shell = makeShell(h);
    attachQuotaAnchor(h, shell);
    h.context.fetch = async () => resp;
    h.load();
    await h.clock.advance(800);
    await new Promise(r => setImmediate(r));
    assert.equal(h.api.quotaSource, 'unavailable');
    assert.equal(quotaHost(h), null);
  }
});

test('auto-refreshes usage after generation finishes and manual refresh requires trusted click', async () => {
  const h = makeHarness();
  const shell = makeShell(h);
  attachQuotaAnchor(h, shell);
  h.context.Date = class extends Date { static now() { return h.clock.now; } };
  let pct = 0.20;
  let fetchCount = 0;
  h.context.fetch = async () => {
    fetchCount += 1;
    return {ok: true, status: 200, text: async () => makeSsrUsageHtml({fiveHourly: pct, weekly: 0.17})};
  };
  const stop = makeStop(h, shell);
  h.load();
  await h.clock.advance(800);
  await new Promise(r => setImmediate(r));
  assert.equal(fetchCount, 1);
  assert.equal(quotaParts(h).cur.textContent, '20%');

  // Finish generation after throttle window -> auto refresh
  pct = 0.25;
  await h.clock.advance(35000);
  stop.remove();
  await h.clock.advance(2500);
  await new Promise(r => setImmediate(r));
  assert.equal(fetchCount, 2);
  assert.equal(quotaParts(h).cur.textContent, '25%');

  // Manual refresh button: untrusted ignored, trusted refreshes after 5s debounce
  const refreshBtn = quotaParts(h).card.querySelector('[data-action="quota-refresh"]');
  assert.ok(refreshBtn);
  pct = 0.30;
  await h.clock.advance(6000);
  refreshBtn.dispatchEvent(new FakeEvent('click', {isTrusted: false}));
  await Promise.resolve();
  assert.equal(fetchCount, 2, 'untrusted click never fetches');
  refreshBtn.dispatchEvent(new FakeEvent('click', {isTrusted: true}));
  await new Promise(r => setImmediate(r));
  assert.equal(fetchCount, 3);
  assert.equal(quotaParts(h).cur.textContent, '30%');
});

test('dispose aborts in-flight usage fetch and ignores late responses', async () => {
  const h = makeHarness();
  const shell = makeShell(h);
  attachQuotaAnchor(h, shell);
  let aborted = false;
  let resolveText;
  h.context.AbortController = class {
    constructor() { this.signal = {aborted: false}; }
    abort() { this.signal.aborted = true; aborted = true; }
  };
  h.context.fetch = async () => ({ok: true, status: 200, text: () => new Promise(r => { resolveText = r; })});
  h.load();
  await h.clock.advance(800);
  h.api.dispose();
  assert.equal(aborted, true, 'dispose aborts in-flight fetch');
  if (resolveText) resolveText(makeSsrUsageHtml());
  await new Promise(r => setImmediate(r));
  assert.equal(quotaHost(h), null);
});
