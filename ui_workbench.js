(() => {
  'use strict';
  // Minimal, reversible read-only UI workbench for the Gemini web app.
  // It only *observes* the page and delegates to native controls that the user could
  // click anyway. It never sends prompts, never calls APIs, never writes storage, never
  // modifies the native editor and never logs message content.
  if (location.origin !== 'https://gemini.google.com' || window.top !== window) return;
  if (window.__geminiWorkbenchV1) return;

  const HOST_ID = 'gemini-ui-workbench-v1';
  const EDITOR = 'input-area-v2 rich-textarea .ql-editor[role="textbox"]';
  const MODEL = '[data-test-id="bard-mode-menu-button"]';
  const PLAN = 'button.remy-plan-pill';
  const STOP = 'input-area-v2 button[aria-label="Stop response"]';
  const CARD = 'remy-confirmation-card-v2';
  const ALLOW = 'gem-button.primary-button button';
  const RESPONSE = 'model-response';
  const COPY = 'copy-button button';
  const MODE_MENU = '[data-test-id="gem-mode-menu"]';
  const DEEP_VALUES = ['High', 'Medium', 'Low'];
  const DEEP_LABELS = {High: '高', Medium: '中', Low: '低'};
  const STATUS_UNKNOWN = '未检测到进行中的生成';
  const DEEP_UNKNOWN = '未核验';
  const DEEP_UNAVAILABLE = '未提供深度入口';
  const SETTLE_MS = 100;
  const RECONCILE_MS = 750;
  const PENDING_TEXT = '待确认 {n}项';
  const BUSY_TEXT = '正在生成';
  const MANUAL_TEXT = '手动确认';
  const AUTO_TEXT = '自动允许已开启';
  const PLAN_TEXT = '任务详情';
  const DEEP_TEXT = '深度';
  const STOP_TEXT = '停止';
  const REPLY_TEXT = '最新回复';
  const COPY_TEXT = '复制回复';
  const MODEL_FALLBACK = '模型选择';

  const CSS = ':host{display:block;width:100%;max-width:100%;box-sizing:border-box;' +
    'font:500 12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:inherit;' +
    'color-scheme:light dark;margin:0}' +
    '.panel{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;' +
    'padding:0 0 6px;box-sizing:border-box}' +
    '.group{display:flex;flex-wrap:wrap;align-items:center;gap:4px;min-width:0}' +
    '.group--wide{flex:1 1 100%}' +
    '.chip{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;' +
    'padding:2px 8px;border-radius:9999px;' +
    'background:color-mix(in srgb,currentColor 7%,transparent);' +
    'white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.chip[data-approval="auto"]{color:light-dark(#8b3500,#ffbb80);' +
    'background:light-dark(#fff0db,#472b10);border:1px solid currentColor}' +
    ':host([data-status="pending"]) [data-role="status"]{font-weight:700;' +
    'background:light-dark(#fff0db,#472b10)}' +
    ':host([data-status="busy"]) [data-role="status"]{font-weight:700}' +
    '[data-action="stop"]:not(:disabled){color:light-dark(#a32121,#ffb4ab)}' +
    'button{min-height:32px}' +
    '.hint:empty{display:none}' +
    '.chip--unknown{background:transparent;border:1px dashed color-mix(in srgb,currentColor 35%,transparent)}' +
    'button{font:inherit;color:inherit;background:transparent;border:1px solid currentColor;' +
    'border-radius:9999px;padding:2px 8px;cursor:pointer;white-space:nowrap;max-width:100%;overflow:hidden}' +
    'button:hover:not(:disabled){background:color-mix(in srgb,currentColor 10%,transparent)}' +
    'button:focus-visible{outline:2px solid currentColor;outline-offset:2px}' +
    'button:disabled{cursor:default;opacity:.5;border-style:dashed}' +
    '.hint{opacity:.8;font-weight:400;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '@media(max-width:560px){.hint{flex:1 1 100%;white-space:normal}}' +
    '@media(prefers-contrast:more){.chip{background:transparent;border:1px solid currentColor}' +
    'button{border-width:2px}}';

  let disposed = false;
  let host = null;
  let navHost = null, navLink = null;
  let api = null;
  let role = null;
  let settle = null;
  let observer = null;
  let interval = null;
  let deepKey = '';

  // ---------------------------------------------------------------------------
  // read-only DOM helpers (no caching of native targets: every action re-queries)
  // ---------------------------------------------------------------------------

  function hidden(element, includeDisabled = true) {
    for (let node = element; node; node = node.parentElement) {
      if (node.inert || node.hasAttribute('inert') ||
          (includeDisabled && (node.hasAttribute('disabled') ||
          node.getAttribute('aria-disabled') === 'true')) ||
          node.getAttribute('aria-hidden') === 'true') return true;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          Number(style.opacity) === 0) return true;
    }
    // Ancestors may intentionally disable hit testing while children restore it.
    if (includeDisabled && getComputedStyle(element).pointerEvents === 'none') return true;
    return false;
  }

  function shown(element) {
    if (!element || !element.isConnected || hidden(element)) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function usable(element) {
    return shown(element) && !element.disabled && !element.matches(':disabled');
  }

  function one(selector, test) {
    const found = [...document.querySelectorAll(selector)].filter(node => node.isConnected && (!test || test(node)));
    return found.length === 1 ? found[0] : null;
  }

  function label(element) {
    const text = (element.innerText || element.textContent || '').trim().replace(/\s+/g, ' ');
    return text.length > 24 ? `${text.slice(0, 24)}…` : text;
  }

  // ---------------------------------------------------------------------------
  // state discovery
  // ---------------------------------------------------------------------------

  function findChatWindow() {
    return [...document.querySelectorAll('chat-window')]
      .find(node => node.isConnected && !hidden(node)) || null;
  }

  function modeLabel() {
    const chat = findChatWindow();
    if (!chat) { deepKey = ''; return '对话'; }
    const classes = (chat.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    if (!classes.includes('is-remy-mode')) { deepKey = ''; return '对话'; }
    return 'Task';
  }

  function findModel() {
    return one(MODEL, node => shown(node) && !!label(node));
  }

  function modelLabel(model) {
    return model ? label(model) : MODEL_FALLBACK;
  }

  function findEditor() {
    return one(EDITOR, shown);
  }

  function findPlan() {
    return one(PLAN, usable);
  }

  function findStop() {
    return one(STOP, usable);
  }

  function isGenerating() {
    return [...document.querySelectorAll(STOP)].some(node => {
      if (!node.isConnected || hidden(node, false)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  }

  function findCards() {
    return [...document.querySelectorAll(CARD)]
      .filter(card => card.isConnected && !hidden(card));
  }

  // A card counts as actionable only when it exposes exactly one enabled, visible,
  // non-inert "Allow"/"允许" primary button that is not shared with another card.
  function allowOf(card) {
    const candidates = [...card.querySelectorAll(ALLOW)]
      .filter(button => button.closest(CARD) === card && usable(button) &&
        /^(允许|Allow)$/i.test(label(button)));
    return candidates.length === 1 ? candidates[0] : null;
  }

  function pendingCards() {
    const cards = [];
    const buttons = new Set();
    for (const card of findCards()) {
      const button = allowOf(card);
      if (!button || buttons.has(button)) continue;
      buttons.add(button);
      cards.push(card);
    }
    return cards;
  }

  function findResponse() {
    const responses = [...document.querySelectorAll(RESPONSE)].filter(shown);
    return responses[responses.length - 1] || null;
  }

  // Never cache a depth across menus, models or routes. This is a native menu
  // observation, not a claim about request serialization or server execution.
  function readDepth() {
    deepKey = '';
    const menus = [...document.querySelectorAll('gem-menu')].filter(shown);
    for (const menu of menus) {
      const levels = [...menu.querySelectorAll('[role="menuitemradio"]')]
        .filter(shown).map(node => ({
          node, value: DEEP_VALUES.find(level => label(node) === level ||
            label(node).startsWith(`${level} `))
        })).filter(entry => entry.value);
      const selected = levels.filter(entry => entry.node.getAttribute('aria-checked') === 'true');
      if (new Set(levels.map(entry => entry.value)).size >= 2 && selected.length === 1) {
        deepKey = selected[0].value;
        return {text: `${DEEP_TEXT}：${DEEP_LABELS[deepKey]}`,
          title: `${deepKey}：仅为当前原生菜单选中项，未验证请求或服务端`};
      }
    }
    const nativeMenu = one(MODE_MENU, shown);
    const hasThinking = nativeMenu && [...nativeMenu.querySelectorAll('[role="menuitem"]')]
      .some(node => /thinking|思考/i.test(label(node)));
    const unavailable = nativeMenu && !hasThinking && modeLabel() === 'Task';
    return {text: unavailable ? DEEP_UNAVAILABLE : DEEP_UNKNOWN,
      title: unavailable ? '当前 Task 原生菜单没有深度入口；不推断请求值或服务端深度'
        : '仅在原生深度菜单展开且选中项明确时显示；不推断当前有效值'};
  }

  function approvalText() {
    const present = !!window.__geminiAutoAllowV1;
    const auto = window.__geminiAutoAllowV1?.mode === 'auto';
    return {text: auto ? AUTO_TEXT : present ? MANUAL_TEXT : '审批状态未核验', auto};
  }

  function statusText(pending, stop) {
    if (pending > 0) return PENDING_TEXT.replace('{n}', String(pending));
    if (stop) return BUSY_TEXT;
    return STATUS_UNKNOWN;
  }

  // ---------------------------------------------------------------------------
  // actions (each re-queries its target; every action requires a trusted event)
  // ---------------------------------------------------------------------------

  function guard(event) {
    if (disposed || !host?.isConnected || !event || event.isTrusted !== true) return false;
    return true;
  }

  function actFocus(event) {
    if (!guard(event)) return;
    const editor = findEditor();
    if (!editor) { refresh(); return; }
    editor.focus({preventScroll: true});
    refresh();
  }

  function actModel(event) {
    if (!guard(event)) return;
    const model = findModel();
    if (!model || !usable(model)) { refresh(); return; }
    if (model.getAttribute('aria-expanded') !== 'true') model.click();
    refresh();
  }

  function actPlan(event) {
    if (!guard(event)) return;
    const plan = findPlan();
    if (!plan) { refresh(); return; }
    plan.click(); // opens the native task detail panel
    refresh();
  }

  function actPending(event) {
    if (!guard(event)) return;
    const card = pendingCards()[0];
    if (!card) { refresh(); return; }
    // Scroll only: approve/deny stays a manual decision.
    card.scrollIntoView({block: 'center', behavior: 'smooth'});
    refresh();
  }

  function actReply(event) {
    if (!guard(event)) return;
    const response = findResponse();
    if (!response) return;
    response.scrollIntoView({block: 'center', behavior: 'smooth'});
  }

  function actCopy(event) {
    if (!guard(event)) return;
    // Copying an in-flight reply is refused instead of pretending to copy.
    if (isGenerating()) return;
    const response = findResponse();
    if (!response) return;
    const copy = [...response.querySelectorAll(COPY)]
      .filter(button => button.closest(RESPONSE) === response && usable(button));
    if (copy.length !== 1) return;
    copy[0].click(); // native copy; the workbench makes no success claim
  }

  function actStop(event) {
    if (!guard(event)) return;
    const stop = findStop();
    if (!stop) { refresh(); return; }
    stop.click();
    refresh();
  }

  const ACTIONS = {
    focus: {text: '输入', run: actFocus},
    model: {text: '模型', run: actModel},
    plan: {text: PLAN_TEXT, run: actPlan},
    pending: {text: '待确认', run: actPending},
    reply: {text: REPLY_TEXT, run: actReply},
    copy: {text: COPY_TEXT, run: actCopy},
    stop: {text: STOP_TEXT, run: actStop},
  };

  // ---------------------------------------------------------------------------
  // rendering
  // ---------------------------------------------------------------------------

  function add(parent, child) {
    parent.appendChild(child);
    return child;
  }

  function text(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function disabled(node, value, why) {
    const next = value ? 'true' : 'false';
    if (node.getAttribute('aria-disabled') !== next) node.setAttribute('aria-disabled', next);
    // Set the property last: some attribute writes can trigger a synchronous redraw that
    // re-applies the native default, so the explicit state must win.
    node.disabled = !!value;
    if (why) {
      if (node.title !== why) node.title = why;
    } else if (node.title) {
      node.removeAttribute('title');
    }
  }

  function makeButton(parent, name) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('data-action', name);
    button.setAttribute('aria-label', ACTIONS[name].text);
    button.textContent = ACTIONS[name].text;
    button.addEventListener('click', event => {
      try {
        ACTIONS[name].run(event);
      } catch (_) {
        refresh();
      }
    });
    return add(parent, button);
  }

  function build() {
    const shadow = host.attachShadow({mode: 'closed'});
    const style = document.createElement('style');
    style.textContent = CSS;
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.setAttribute('role', 'toolbar');
    panel.setAttribute('aria-label', 'Gemini 工作台');
    panel.setAttribute('aria-orientation', 'horizontal');

    const modelGroup = add(panel, document.createElement('div'));
    modelGroup.className = 'group';
    const modeChip = add(modelGroup, document.createElement('span'));
    modeChip.className = 'chip';
    modeChip.setAttribute('data-role', 'mode');

    const autoGroup = add(panel, document.createElement('div'));
    autoGroup.className = 'group';
    const approvalChip = add(autoGroup, document.createElement('span'));
    approvalChip.className = 'chip';
    approvalChip.setAttribute('data-role', 'approval');

    const modelGroup2 = add(panel, document.createElement('div'));
    modelGroup2.className = 'group';
    const modelChip = makeButton(modelGroup2, 'model');
    modelChip.className = 'chip';
    modelChip.setAttribute('data-role', 'model');
    const deepChip = add(modelGroup2, document.createElement('span'));
    deepChip.className = 'chip chip--unknown';
    deepChip.setAttribute('data-role', 'depth');

    const statusChip = add(panel, document.createElement('span'));
    statusChip.className = 'chip';
    statusChip.setAttribute('data-role', 'status');

    const actions = add(panel, document.createElement('div'));
    actions.className = 'group group--wide';
    const buttons = {};
    buttons.model = modelChip;
    for (const name of Object.keys(ACTIONS)) {
      if (name !== 'model') buttons[name] = makeButton(actions, name);
    }

    const hint = add(panel, document.createElement('span'));
    hint.className = 'hint';
    hint.setAttribute('data-role', 'hint');
    hint.setAttribute('aria-live', 'polite');

    const status = add(shadow, document.createElement('div'));
    status.className = 'chip';
    status.setAttribute('data-role', 'live');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    status.style.cssText = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;' +
      'overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0';

    shadow.append(style, panel);
    return {modeChip, approvalChip, modelChip, deepChip, statusChip, status, hint, buttons};
  }

  // Single refresh path for both the (merged) MutationObserver and the low-frequency
  // reconcile timer. All writes are guarded by equality checks so the panel cannot
  // feed its own observer (and the observer does not watch this host's subtree anyway).
  function refresh() {
    if (disposed || !host || !role) return;
    place();

    const mode = modeLabel();
    text(role.modeChip, mode);
    role.modeChip.setAttribute('data-mode-label', mode);
    role.modeChip.title = `当前界面：${mode}`;

    const approval = approvalText();
    text(role.approvalChip, approval.text);
    role.approvalChip.setAttribute('data-approval', approval.auto ? 'auto' : 'manual');
    role.approvalChip.title = approval.auto
      ? '自动允许已开启：批准当前及后续有效确认卡片，可能执行命令'
      : '每个确认卡片都需要手动点击';

    role.approvalChip.setAttribute('aria-label', approval.text);

    const model = findModel();
    text(role.modelChip, modelLabel(model));
    role.modelChip.title = `模型：${modelLabel(model)}（点击“${ACTIONS.model.text}”打开原生菜单）`;

    const depth = readDepth(mode);
    text(role.deepChip, depth.text);
    role.deepChip.title = depth.title;
    const verified = deepKey !== '';
    role.deepChip.classList.toggle('chip--unknown', !verified);
    role.deepChip.setAttribute('data-depth', verified ? deepKey.split('|').pop() : 'unknown');

    const cards = pendingCards();
    const stop = findStop();
    const generating = isGenerating();
    const response = findResponse();
    const plan = findPlan();
    const editor = findEditor();

    text(role.statusChip, statusText(cards.length, generating));
    role.statusChip.title = cards.length
      ? '存在需要你确认的卡片；工作台不会替你批准或拒绝'
      : generating
        ? '原生停止按钮可见，本轮回复仍在生成'
        : '未发现进行中的生成；不表示任务已完成';

    const copy = response
      ? [...response.querySelectorAll(COPY)].filter(button => button.closest(RESPONSE) === response && usable(button))
      : [];
    const set = (name, enabled, why) => {
      // Coerce once: some flags are element-or-null, and a raw element must never leak
      // into the disabled state as a truthy object.
      const on = !!enabled;
      disabled(role.buttons[name], !on, why);
    };
    set('focus', !!editor, editor ? '' : '未找到唯一的输入编辑器');
    set('model', !!model, model ? '' : '未找到原生模型按钮');
    set('plan', !!plan, plan ? '' : '当前界面未提供原生任务详情入口');
    set('pending', cards.length > 0, cards.length ? '' : '当前没有可操作的确认卡片');
    set('reply', !!response, response ? '' : '未找到回复区域');
    set('copy', !!response && !generating && copy.length === 1,
      !response ? '未找到回复区域' : generating ? '回复仍在生成，完成前不复制' : copy.length === 1 ? '' : '未找到唯一的原生复制按钮');
    set('stop', !!stop, stop ? '' : '原生停止按钮当前不可用或存在多个');

    const hint = '';
    text(role.hint, hint);
    if (hint && !role.hint.title) role.hint.title = hint;
    if (!hint && role.hint.title) role.hint.removeAttribute('title');

    text(role.status, `${statusText(cards.length, generating)}；审批：${approval.text}；深度：${depth.text}`);
    const state = cards.length ? 'pending' : generating ? 'busy' : 'idle';
    if (host.getAttribute('data-status') !== state) host.setAttribute('data-status', state);
    const approvalMode = approval.auto ? 'auto' : 'manual';
    if (host.getAttribute('data-approval') !== approvalMode) host.setAttribute('data-approval', approvalMode);
  }

  // ---------------------------------------------------------------------------
  // placement / lifecycle
  // ---------------------------------------------------------------------------

  function placeNewTask() {
    if (!navHost || disposed) return;
    const anchor = one('[data-test-id="new-chat-button"]', shown);
    const link = anchor?.querySelector('a');
    const path = link?.getAttribute('href') || '';
    // Preserve the account prefix, but never copy prompt/action/auth query values.
    const match = path.match(/^(\/u\/\d+)?\/app\/?(?:\?.*)?$/);
    if (!anchor?.parentElement || !match) {
      if (navHost.isConnected) navHost.remove();
      return;
    }
    const href = `${match[1] || ''}/app?feature=agent`;
    if (navLink.getAttribute('href') !== href) navLink.setAttribute('href', href);
    if (navHost.parentElement !== anchor.parentElement || anchor.nextElementSibling !== navHost) {
      anchor.parentElement.insertBefore(navHost, anchor.nextElementSibling);
    }
  }

  function buildNewTask() {
    navHost = document.createElement('div');
    navHost.id = 'gemini-new-task-v1';
    navHost.style.cssText = 'display:block;width:100%;min-width:0;box-sizing:border-box;pointer-events:auto;';
    const shadow = navHost.attachShadow({mode: 'closed'});
    const style = document.createElement('style');
    style.textContent = ':host{color:inherit;font:500 14px system-ui;container-type:inline-size}' +
      'a{display:flex;align-items:center;gap:12px;min-height:32px;padding:0 12px;' +
      'margin:2px 0 4px;border-radius:24px;box-sizing:border-box;color:inherit;' +
      'text-decoration:none;white-space:nowrap;overflow:hidden}' +
      'a:hover{background:color-mix(in srgb,currentColor 10%,transparent)}' +
      'a:focus-visible{outline:2px solid currentColor;outline-offset:-2px}' +
      '.icon{font-size:22px;font-weight:400;min-width:20px;text-align:center}' +
      '@container(max-width:80px){.label{display:none}a{justify-content:center;padding:0}}';
    navLink = document.createElement('a');
    navLink.setAttribute('aria-label', 'New task');
    navLink.title = '直接打开新的 Task，不发送消息；需要当前账号具有 Task 权限';
    const icon = document.createElement('span');
    icon.className = 'icon'; icon.textContent = '+'; icon.setAttribute('aria-hidden', 'true');
    const labelNode = document.createElement('span');
    labelNode.className = 'label'; labelNode.textContent = 'New task';
    navLink.append(icon, labelNode);
    navLink.addEventListener('click', event => {
      if (disposed || !event.isTrusted) { event.preventDefault(); return; }
      const editor = findEditor();
      if ((editor?.innerText || '').trim() || isGenerating() || pendingCards().length) {
        if (!window.confirm('新建 Task 将离开当前页面。请先保存草稿或处理进行中的任务，仍要继续吗？')) event.preventDefault();
      }
    });
    shadow.append(style, navLink);
  }

  function findAnchor() {
    const area = one('input-area-v2', node => !!node.parentElement);
    if (!area) return {area: null};
    return {area};
  }

  function place() {
    if (disposed || !host) return;
    placeNewTask();
    const {area} = findAnchor();
    if (!area || !area.parentElement) {
      if (host.isConnected) host.remove();
      return;
    }
    if (host.parentElement !== area.parentElement || host.nextElementSibling !== area) {
      area.parentElement.insertBefore(host, area);
    }
  }

  function schedule() {
    if (disposed || settle !== null) return;
    settle = setTimeout(() => {
      settle = null;
      refresh();
    }, SETTLE_MS);
  }

  function observe() {
    observer = new MutationObserver(records => {
      if (disposed) return;
      // Ignore everything this panel does to itself.
      const foreign = records.some(record => {
        const target = record.target;
        if (!target) return false;
        if (target === host || (host && host.contains(target))) return false;
        if (target === navHost || navHost?.contains(target)) return false;
        return true;
      });
      if (!foreign) return;
      schedule();
    });
    observer.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'aria-label', 'aria-checked', 'aria-selected', 'aria-current',
        'disabled', 'aria-disabled', 'aria-hidden', 'inert', 'style', 'hidden']
    });
  }

  function reconcile() {
    if (disposed) return;
    refresh();
  }

  function mount() {
    if (disposed || host) return;
    buildNewTask();
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'display:block;width:100%;max-width:100%;box-sizing:border-box;pointer-events:auto;';
    role = build();
    place();
    refresh();
    observe();
    interval = setInterval(reconcile, RECONCILE_MS);
  }

  function dispose() {
    if (settle !== null) { clearTimeout(settle); settle = null; }
    if (interval !== null) { clearInterval(interval); interval = null; }
    observer?.disconnect();
    observer = null;
    document.removeEventListener('DOMContentLoaded', mount);
    host?.remove();
    navHost?.remove();
    navHost = null; navLink = null;
    host = null;
    role = null;
  }

  function detach() {
    disposed = true;
    dispose();
    if (window.__geminiWorkbenchV1 === api) delete window.__geminiWorkbenchV1;
    api = null;
  }

  api = Object.freeze({
    dispose: detach,
    get mounted() { return !!(host && host.isConnected); },
    get host() { return host; },
  });
  window.__geminiWorkbenchV1 = api;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, {once: true});
  } else {
    mount();
  }
})();
