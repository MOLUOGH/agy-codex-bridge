import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { clearConversationTitleCache } from '../lib/conversation-titles.mjs';
import { renderBridgeSidebarHtml, startBridgeWebUi } from '../lib/sidecar-ui.mjs';
import {
  ackNotification,
  askCodex,
  bindCodexChat,
  bindConversationDirect,
  claimNextQueuedTask,
  finalizeTaskDelivery,
  getBridgeSettings,
  getNotifications,
  getStatus,
  initializeStore,
  notifyCodex,
  recordSidecarHeartbeat,
  reportProgress,
  sendTask,
  submitResult
} from '../lib/store.mjs';

const SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONV_ID = '10000000-0000-4000-8000-000000000002';
const CONV_DEFAULT = '10000000-0000-4000-8000-000000000001';
const CONV_UNBOUND = '10000000-0000-4000-8000-000000000003';
const CONV_ACTIVE_ALT = '10000000-0000-4000-8000-000000000004';
const UI_TOKEN = 'test-sidecar-secret-token-987654';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-ui-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      clearConversationTitleCache();
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    });
}

test('sidecar.json & plugin logo: registers AUX_PANE + SIDEBAR entrypoints and uses explicit high-contrast SVG colors', () => {
  const sidecarManifest = JSON.parse(
    readFileSync(join(SOURCE_DIR, 'sidecars', 'bridge', 'sidecar.json'), 'utf8')
  );
  assert.equal(sidecarManifest.has_web_ui, true);
  const views = sidecarManifest.ui_config?.views || [];
  assert.equal(views.length, 2);
  assert.deepEqual(
    views.map(v => ({ path: v.path, entrypoint: v.entrypoint, title: v.title })),
    [
      { path: '/', entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', title: 'Codex Bridge' },
      { path: '/sidebar', entrypoint: 'SIDECAR_UI_ENTRYPOINT_SIDEBAR', title: 'Codex Bridge' }
    ]
  );

  const pluginManifest = JSON.parse(readFileSync(join(SOURCE_DIR, 'plugin.json'), 'utf8'));
  assert.equal(pluginManifest.logo, 'assets/logo.svg');
  const logoSvg = readFileSync(join(SOURCE_DIR, pluginManifest.logo), 'utf8');
  assert.match(logoSvg, /<svg\b/);
  assert.equal(/currentColor/i.test(logoSvg), false, 'logo.svg must not use currentColor (renders black inside <img>)');
  assert.match(logoSvg, /#[0-9a-fA-F]{6}/);
});

test('sidecar-ui: enforces token auth, serves safe HTML/preload, and supports bind/authorize/detail/clear/cancel endpoints', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath);

  // Mock preload.js via ANTIGRAVITY_EXECUTABLE_DATA_DIR (<appData>/sidecar_data/<plugin>/<sidecar>/data)
  const appDataDir = join(dir, 'app_data');
  const sdkDir = join(appDataDir, 'lib', 'node_modules', 'sidecar_sdk');
  const sidecarExecDataDir = join(appDataDir, 'sidecar_data', 'agy-codex-bridge', 'bridge', 'data');
  mkdirSync(sdkDir, { recursive: true });
  mkdirSync(sidecarExecDataDir, { recursive: true });
  writeFileSync(join(sdkDir, 'preload.js'), 'window.__MOCK_PRELOAD__ = true;\n', 'utf8');

  let nudges = 0;
  const ui = await startBridgeWebUi({
    dbPath,
    port: 0,
    token: UI_TOKEN,
    version: '0.3.0',
    onNudgeWorker: () => { nudges++; },
    env: {
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: sidecarExecDataDir,
      AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1'
    }
  });

  try {
    assert.ok(ui.port > 0);
    const base = `http://127.0.0.1:${ui.port}`;

    // 1. HTML shell (both / and /sidebar) and preload.js work, contain zero innerHTML sinks, and are SafeContentFrame blob:-compatible
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    const html = await htmlRes.text();
    assert.match(html, /<span id="status-headline">Codex Bridge<\/span>/);
    assert.match(html, /id="about-version-pill"[^>]*>v0\.3\.0</);
    assert.match(html, /data-surface="aux"/);
    assert.equal(html.includes('innerHTML'), false);
    assert.equal(html.includes('insertAdjacentHTML'), false);
    assert.equal(html.includes("base-uri 'none'"), false);
    assert.equal(html.includes("connect-src 'self'"), false);
    assert.equal(html.includes('gen-bind-btn'), false, 'Legacy bind-code button must be removed from Web UI');
    assert.equal(html.includes('生成并复制绑定码'), false, 'Legacy bind-code label must be removed from Web UI');
    assert.equal(html.includes('id="surface-pill"'), false, 'Duplicate [当前对话] header pill must be removed');
    assert.equal(html.includes('id="conv-scope-bar"'), false, 'Duplicated horizontal session filter bar must be removed');
    assert.equal(html.includes('ptmod-codex-bridge-stats'), false, 'Bulky 4-column stat grid must be replaced by count-bearing filter pills');
    assert.match(html, /复制指令 · Codex/);
    assert.match(html, /__ANTIGRAVITY_SIDECAR_CONFIG__/);

    // CSS regression assertions: Windows Chromium dark-mode <select> + <option> white-on-white fix & outer horizontal padding >= 14px
    assert.match(html, /:root\s*\{\s*color-scheme:\s*dark;[\s\S]*?--background:\s*#09090b;[\s\S]*?--foreground:\s*#f4f4f5;/);
    assert.match(html, /\.ptmod-codex-bridge-select\s*\{[\s\S]*?color-scheme:\s*dark;/);
    assert.match(
      html,
      /\.ptmod-codex-bridge-select option,\s*\.ptmod-codex-bridge-select optgroup\s*\{[\s\S]*?background-color:\s*#18181b;[\s\S]*?color:\s*#f4f4f5;/
    );
    for (const selId of [
      'header-lang-select',
      'setting-language-select',
      'setting-timeout-select',
      'setting-timeout-custom-unit',
      'update-channel-select'
    ]) {
      assert.match(html, new RegExp(`<select[^>]*class="[^"]*ptmod-codex-bridge-select[^"]*"[^>]*id="${selId}"`));
    }
    assert.match(html, /\.ptmod-codex-bridge-wrap\s*\{[\s\S]*?box-sizing:\s*border-box;[\s\S]*?padding:\s*14px 16px;/);
    assert.equal(html.includes('var(--foreground, #1f2328)'), false, 'Dark-mode root must not leave dark #1f2328 foreground fallbacks on #09090b background');
    assert.equal(html.includes('var(--muted-foreground, #667085)'), false, 'Dark-mode root must use light muted-foreground fallbacks');

    // Verify slim Aux Pane #top-actions + '...' (#aux-more-menu) ordering:
    // Visible: [复制指令 · Codex] -> [Claude] -> [⋯]
    // Inside ⋯ menu: 修改会话备注 -> 手动配对 ID -> 设为默认兜底会话 -> 移除本会话授权
    const idxCopyCta = html.indexOf('id="copy-pairing-btn"');
    const idxCopyClaude = html.indexOf('id="copy-claude-pairing-btn"');
    const idxAuxMoreBtn = html.indexOf('id="aux-more-btn"');
    const idxEditLabel = html.indexOf('id="edit-aux-label-btn"');
    const idxEditCodex = html.indexOf('id="edit-aux-codex-btn"');
    const idxBindDefault = html.indexOf('id="bind-current-btn"');
    const idxUnbind = html.indexOf('id="unbind-btn"');
    assert.ok(idxCopyCta > 0 && idxCopyCta < idxCopyClaude);
    assert.ok(idxCopyClaude < idxAuxMoreBtn);
    assert.ok(idxAuxMoreBtn < idxEditLabel);
    assert.ok(idxEditLabel < idxEditCodex);
    assert.ok(idxEditCodex < idxBindDefault);
    assert.ok(idxBindDefault < idxUnbind);

    const sidebarHtmlRes = await fetch(`${base}/sidebar`);
    assert.equal(sidebarHtmlRes.status, 200);
    const sidebarHtml = await sidebarHtmlRes.text();
    assert.match(sidebarHtml, /data-surface="sidebar"/);
    assert.equal(sidebarHtml.includes('innerHTML'), false);
    assert.equal(sidebarHtml.includes('insertAdjacentHTML'), false);
    assert.match(renderBridgeSidebarHtml({ version: '0.3.0' }), /data-surface="sidebar"/);

    const preloadRes = await fetch(`${base}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.match(await preloadRes.text(), /__MOCK_PRELOAD__/);
    assert.equal((await fetch(`${base}/`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/sidebar`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/preload.js`, { method: 'HEAD' })).status, 200);

    // 2. Unauthenticated / wrong-token API calls return 401 across all endpoints
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    assert.equal((await fetch(`${base}/api/status?token=wrong`)).status, 401);
    assert.equal((await fetch(`${base}/api/bind-code`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/authorize-conversation`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/tasks/detail?task_id=abc`)).status, 401);
    assert.equal((await fetch(`${base}/api/tasks/clear-history`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/bind-codex-chat`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/notifications/detail?message_id=abc`)).status, 401);
    assert.equal((await fetch(`${base}/api/notifications/clear-processed`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/settings`)).status, 401);
    assert.equal((await fetch(`${base}/api/settings`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/doctor`)).status, 401);
    assert.equal((await fetch(`${base}/api/updates/check`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/updates/install`, { method: 'POST' })).status, 401);

    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Sidecar-Token': UI_TOKEN
    };

    // 3. Generate bind code
    const bindCodeRes = await fetch(`${base}/api/bind-code`, { method: 'POST', headers: authHeaders, body: '{}' });
    assert.equal(bindCodeRes.status, 200);
    const bindCodeData = await bindCodeRes.json();
    assert.match(bindCodeData.bind_command, /^Codex bridge bind [0-9a-f]{24}$/);

    // 4. Direct conversation binding from Aux Pane + non-default pairing authorization
    const bindConvRes = await fetch(`${base}/api/bind-conversation`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ conversation_id: CONV_ID })
    });
    assert.equal(bindConvRes.status, 200);
    assert.equal(nudges, 1);

    const authPairRes = await fetch(`${base}/api/authorize-conversation`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        conversation_id: CONV_ACTIVE_ALT,
        workspace: 'file:///d:/workspace/alt-service',
        make_default: false
      })
    });
    assert.equal(authPairRes.status, 200);
    const authPairData = await authPairRes.json();
    assert.equal(authPairData.authorized, true);
    assert.equal(authPairData.is_default, false);
    assert.equal(authPairData.workspace_name, 'alt-service');
    assert.match(authPairData.pairing_prompt, new RegExp(CONV_ACTIVE_ALT));

    // 5. Queue 2 tasks, inspect full detail, cancel via POST, and clear history
    const t1 = await sendTask(dbPath, { prompt: 'Full prompt text '.repeat(30), title: 'One' });
    await sendTask(dbPath, { prompt: 'UI Task 2', title: 'Two' });
    submitResult(dbPath, { task_id: t1.task_id, result: 'Full result body '.repeat(30) });

    const detailRes = await fetch(`${base}/api/tasks/detail?task_id=${t1.task_id}`, { headers: authHeaders });
    assert.equal(detailRes.status, 200);
    const detailData = await detailRes.json();
    assert.equal(detailData.prompt, 'Full prompt text '.repeat(30));
    assert.equal(detailData.result, 'Full result body '.repeat(30));

    const statusRes = await fetch(`${base}/api/status?limit=10`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(statusRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    const statusData = await statusRes.json();
    assert.equal(statusData.bound, true);
    assert.equal(statusData.conversation_id, CONV_ID);
    assert.equal(statusData.sidecar_healthy, true);
    assert.equal(statusData.queue_counts.queued, 1);
    assert.equal(statusData.queue_counts.done, 1);

    const clearHistRes = await fetch(`${base}/api/tasks/clear-history`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}'
    });
    assert.equal(clearHistRes.status, 200);
    assert.equal((await clearHistRes.json()).deleted_count, 1);

    const cancelAllRes = await fetch(`${base}/api/tasks/cancel`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ cancel_all_queued: true })
    });
    assert.equal(cancelAllRes.status, 200);
    assert.equal((await cancelAllRes.json()).cancelled_count, 1);

    // 6. preload.js boot metadata endpoint returns 200 (and 401 without token)
    assert.equal((await fetch(`${base}/_sidecar/get-conversation-metadata`, { method: 'POST', body: '{}' })).status, 401);
    const metaRes = await fetch(`${base}/_sidecar/get-conversation-metadata`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ conversationId: CONV_ID })
    });
    assert.equal(metaRes.status, 200);

    // 7. Unbind endpoint revokes bound conversation
    const unbindRes = await fetch(`${base}/api/unbind`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clear_authorized: true })
    });
    assert.equal(unbindRes.status, 200);
    assert.equal((await unbindRes.json()).bound, false);
  } finally {
    await ui.close();
  }
}));

function buildMiniDomHarness({
  html,
  base,
  token,
  hostConversationId,
  hostWorkspaceUris,
  viewportWidth = 420,
  viewportHeight = 680,
  navigatorLanguage = 'zh-CN',
  onToggleConversation,
  onClipboardWrite
}) {
  const surfaceMatch = /<html[^>]*data-surface="([^"]+)"/.exec(html);
  const initialSurface = surfaceMatch ? surfaceMatch[1] : 'aux';
  const elementsById = new Map();
  const filterTabElements = [];
  const docListeners = new Map();
  const winListeners = new Map();

  class FakeElement {
    constructor(tagName, id = '') {
      this.tagName = tagName.toUpperCase();
      this.id = id;
      this.hidden = false;
      this.disabled = false;
      this.textContent = '';
      this.title = '';
      this.value = '';
      this.href = '';
      this.options = [];
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.listeners = new Map();
      this._rect = { left: 24, right: 42, top: 48, bottom: 66, width: 18, height: 18 };
      this._classes = new Set();
      this.classList = {
        add: (...names) => names.forEach(n => this._classes.add(n)),
        remove: (...names) => names.forEach(n => this._classes.delete(n)),
        contains: name => this._classes.has(name)
      };
    }
    set className(val) {
      this._classes = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    get className() {
      return [...this._classes].join(' ');
    }
    getBoundingClientRect() {
      return { ...this._rect };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
        this.options.push(child);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        child.parentElement = null;
        this.children.splice(idx, 1);
      }
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [...nodes];
      for (const n of nodes) n.parentElement = this;
    }
    closest(selector) {
      let cur = this;
      const upperTag = /^[a-zA-Z][a-zA-Z0-9-]*$/.test(selector) ? selector.toUpperCase() : '';
      while (cur) {
        if (upperTag && cur.tagName === upperTag) return cur;
        if (selector.startsWith('#') && cur.id === selector.slice(1)) return cur;
        if (selector.startsWith('.') && cur.classList.contains(selector.slice(1))) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    async dispatch(type, extra = {}) {
      if (this.disabled) return;
      for (const fn of this.listeners.get(type) || []) {
        await fn({ preventDefault() {}, stopPropagation() {}, currentTarget: this, target: this, ...extra });
      }
    }
    async click() {
      await this.dispatch('click');
    }
    async change(newValue) {
      if (newValue !== undefined) this.value = String(newValue);
      await this.dispatch('change');
    }
    select() {}
  }

  const registerId = (id, tag = 'div', initialHidden = false) => {
    const el = new FakeElement(tag, id);
    el.hidden = initialHidden;
    elementsById.set(id, el);
    return el;
  };

  registerId('status-dot', 'span');
  registerId('status-headline', 'span');
  registerId('sidebar-nav-tabs', 'div', initialSurface !== 'sidebar');
  registerId('nav-tab-console', 'button');
  registerId('nav-tab-settings', 'button');
  registerId('nav-tab-settings-label', 'span');
  registerId('settings-update-dot', 'span', true);
  registerId('heartbeat-text', 'span');
  registerId('header-ping-btn', 'button');
  const headerLangSel = registerId('header-lang-select', 'select');
  for (const v of ['auto', 'zh-CN', 'en']) {
    const opt = new FakeElement('option');
    opt.value = v;
    headerLangSel.appendChild(opt);
  }
  headerLangSel.value = 'auto';
  registerId('header-refresh-btn', 'button', true);
  registerId('update-available-banner', 'div', true);
  registerId('update-banner-text', 'span');
  registerId('update-banner-action-btn', 'button');
  registerId('update-banner-dismiss-btn', 'button');
  registerId('ping-result-panel', 'div', true);
  registerId('ping-panel-title', 'span');
  registerId('ping-overall-pill', 'span');
  registerId('ping-total-latency', 'span');
  registerId('close-ping-btn', 'button');
  registerId('ping-hop-list', 'div');
  registerId('aux-conv-box', 'div', initialSurface === 'sidebar');
  registerId('aux-meta-row', 'div', true);
  registerId('bound-conv-title', 'span');
  registerId('bound-conv-label', 'span', true);
  registerId('bound-conv-workspace', 'span', true);
  registerId('bound-conv-codex', 'span', true);
  registerId('edit-aux-codex-btn', 'button', true);
  registerId('edit-aux-label-btn', 'button', true);
  registerId('aux-label-editor', 'div', true);
  registerId('aux-label-input', 'input');
  registerId('save-aux-label-btn', 'button');
  registerId('cancel-aux-label-btn', 'button');
  registerId('aux-codex-editor', 'div', true);
  registerId('aux-codex-input', 'input');
  registerId('save-aux-codex-btn', 'button');
  registerId('cancel-aux-codex-btn', 'button');
  registerId('bound-conv-badge', 'span');
  const authBadgeHelp = registerId('auth-badge-help-btn', 'button');
  authBadgeHelp.className = 'ptmod-codex-bridge-help-btn';
  registerId('bound-conv-uuid', 'button', true);
  registerId('bound-conv-desc', 'p', true);
  registerId('top-actions', 'div', initialSurface === 'sidebar');
  const copyBtn = registerId('copy-pairing-btn', 'button', true);
  copyBtn.className = 'ptmod-codex-bridge-btn small';
  const copyClaudeBtn = registerId('copy-claude-pairing-btn', 'button', true);
  copyClaudeBtn.className = 'ptmod-codex-bridge-btn secondary small';
  const auxMoreWrap = registerId('aux-more-wrap', 'div', true);
  auxMoreWrap.className = 'ptmod-codex-bridge-menu-wrap';
  const auxMoreBtn = registerId('aux-more-btn', 'button');
  auxMoreBtn.className = 'ptmod-codex-bridge-more-btn';
  auxMoreBtn.setAttribute('aria-expanded', 'false');
  const auxMoreMenu = registerId('aux-more-menu', 'div', true);
  auxMoreMenu.className = 'ptmod-codex-bridge-overflow-menu';
  auxMoreWrap.appendChild(auxMoreBtn);
  auxMoreWrap.appendChild(auxMoreMenu);
  const bindDefBtn = registerId('bind-current-btn', 'button', true);
  bindDefBtn.className = 'ptmod-codex-bridge-menu-item';
  const unbindBtnEl = registerId('unbind-btn', 'button', true);
  unbindBtnEl.className = 'ptmod-codex-bridge-menu-item danger-item';
  auxMoreMenu.appendChild(elementsById.get('edit-aux-label-btn'));
  auxMoreMenu.appendChild(elementsById.get('edit-aux-codex-btn'));
  auxMoreMenu.appendChild(bindDefBtn);
  auxMoreMenu.appendChild(unbindBtnEl);
  registerId('pairing-panel', 'div', true);
  registerId('pairing-panel-hint', 'span');
  registerId('pairing-box', 'div');
  registerId('pairing-first-run-tip', 'p');
  registerId('copy-pairing-again-btn', 'button');
  registerId('close-pairing-btn', 'button');
  registerId('feedback-toast', 'div', true);
  registerId('onboarding-guide-card', 'section', true);
  registerId('onboard-heading', 'h2');
  registerId('onboard-pill', 'span');
  registerId('onboard-submeta', 'span');
  registerId('onboard-svg', 'svg');
  registerId('onboard-svg-step1', 'text');
  registerId('onboard-svg-step2', 'text');
  registerId('onboard-svg-step3', 'text');
  registerId('onboard-s1-title', 'span');
  registerId('onboard-s1-desc', 'p');
  registerId('onboard-s2-title', 'span');
  registerId('onboard-s2-desc', 'p');
  registerId('onboard-s3-title', 'span');
  registerId('onboard-s3-desc', 'p');
  registerId('onboard-actions', 'div', true);
  registerId('onboard-copy-codex-btn', 'button');
  registerId('onboard-copy-claude-btn', 'button');
  registerId('sidebar-sessions-section', 'section', initialSurface !== 'sidebar');
  registerId('sidebar-sessions-title', 'h2');
  const sessionsHelp = registerId('sessions-help-btn', 'button');
  sessionsHelp.className = 'ptmod-codex-bridge-help-btn';
  registerId('authorized-count-text', 'span');
  registerId('clear-session-filter-btn', 'button', true);
  registerId('clear-all-bindings-btn', 'button', true);
  registerId('authorized-conv-list', 'div');
  registerId('task-section', 'section', initialSurface !== 'sidebar');
  registerId('task-section-title', 'h2');
  registerId('clear-history-btn', 'button', true);
  registerId('cancel-queued-btn', 'button', true);
  registerId('refresh-btn', 'button', true);
  registerId('task-list', 'div');
  registerId('notification-section', 'section', initialSurface !== 'sidebar');
  registerId('notification-section-title', 'h2');
  registerId('clear-notifications-btn', 'button', true);
  registerId('notif-count-saved', 'span');
  registerId('notif-count-delivered', 'span');
  registerId('notif-count-processed', 'span');
  registerId('notif-label-saved', 'span');
  registerId('notif-label-delivered', 'span');
  registerId('notif-label-processed', 'span');
  registerId('notification-list', 'div');
  registerId('ask-section', 'section', initialSurface !== 'sidebar');
  registerId('ask-section-title', 'h2');
  registerId('clear-asks-btn', 'button', true);
  registerId('ask-count-running', 'span');
  registerId('ask-count-done', 'span');
  registerId('ask-count-failed', 'span');
  registerId('ask-label-running', 'span');
  registerId('ask-label-done', 'span');
  registerId('ask-label-failed', 'span');
  registerId('ask-list', 'div');
  registerId('settings-view', 'div', true);
  registerId('settings-card-title', 'h2');
  registerId('setting-lang-title', 'span');
  registerId('setting-lang-desc', 'span');
  const settingLangSel = registerId('setting-language-select', 'select');
  for (const v of ['auto', 'zh-CN', 'en']) {
    const opt = new FakeElement('option');
    opt.value = v;
    settingLangSel.appendChild(opt);
  }
  settingLangSel.value = 'auto';
  registerId('setting-timeout-title', 'span');
  registerId('setting-timeout-desc', 'span');
  const timeoutSel = registerId('setting-timeout-select', 'select');
  for (const v of ['900', '1800', '3600', '7200', '21600', 'custom']) {
    const opt = new FakeElement('option');
    opt.value = v;
    opt.textContent = v === 'custom' ? '自定义…' : v;
    timeoutSel.appendChild(opt);
  }
  registerId('setting-timeout-custom-row', 'div', true);
  registerId('setting-timeout-custom-input', 'input');
  const timeoutUnitSel = registerId('setting-timeout-custom-unit', 'select');
  for (const u of ['60', '1']) {
    const opt = new FakeElement('option');
    opt.value = u;
    timeoutUnitSel.appendChild(opt);
  }
  timeoutUnitSel.value = '60';
  registerId('save-custom-timeout-btn', 'button');
  const stopToggle = registerId('setting-stop-hook-toggle', 'button');
  stopToggle.setAttribute('aria-checked', 'true');
  const autoAllowToggle = registerId('setting-auto-allow-toggle', 'button');
  autoAllowToggle.setAttribute('aria-checked', 'true');
  registerId('doctor-card', 'section');
  registerId('doctor-overall-pill', 'span');
  registerId('run-doctor-btn', 'button');
  registerId('doctor-check-list', 'div');
  registerId('about-repo-link', 'a');
  registerId('about-version-pill', 'span');
  registerId('update-status-text', 'span');
  registerId('install-update-btn', 'button', true);
  registerId('check-updates-btn', 'button');
  registerId('update-inline-alert', 'div', true);
  registerId('update-inline-alert-text', 'span');
  registerId('queue-idle-update-btn', 'button', true);
  registerId('cancel-queued-update-btn', 'button', true);
  registerId('update-notes-box', 'div', true);
  registerId('update-notes-header', 'span');
  registerId('update-release-link', 'a');
  registerId('update-notes-text', 'div');
  const chanSel = registerId('update-channel-select', 'select');
  for (const v of ['stable', 'beta']) {
    const opt = new FakeElement('option');
    opt.value = v;
    chanSel.appendChild(opt);
  }
  const autoCheckToggle = registerId('auto-check-updates-toggle', 'button');
  autoCheckToggle.setAttribute('aria-checked', 'true');
  const autoInstallToggle = registerId('auto-install-updates-toggle', 'button');
  autoInstallToggle.setAttribute('aria-checked', 'false');
  const popEl = registerId('help-popover', 'div', true);
  popEl._rect = { left: 12, right: 288, top: 64, bottom: 152, width: 276, height: 88 };

  for (const filter of ['all', 'active', 'done', 'cancelled', 'failed']) {
    const tab = registerId(`filter-tab-${filter}`, 'button');
    tab.className = 'ptmod-codex-bridge-tab';
    tab.setAttribute('data-filter', filter);
    tab.setAttribute('aria-selected', filter === 'all' ? 'true' : 'false');
    filterTabElements.push(tab);
  }

  const docEl = new FakeElement('html');
  docEl.setAttribute('data-surface', initialSurface);
  docEl.clientWidth = viewportWidth;
  docEl.clientHeight = viewportHeight;
  const bodyEl = new FakeElement('body');

  const documentObj = {
    hidden: false,
    documentElement: docEl,
    body: bodyEl,
    getElementById: id => elementsById.get(id) || null,
    querySelectorAll: selector => {
      if (selector.includes('.ptmod-codex-bridge-tab')) return filterTabElements;
      return [];
    },
    createElement: tag => new FakeElement(tag),
    execCommand: () => true,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  const inFlight = new Set();
  const track = p => {
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
    return p;
  };
  const flush = async () => {
    await new Promise(r => setTimeout(r, 10));
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
      await new Promise(r => setTimeout(r, 10));
    }
  };

  const windowObj = {
    innerWidth: viewportWidth,
    innerHeight: viewportHeight,
    location: { search: '' },
    getSelection: () => '',
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    __ANTIGRAVITY_SIDECAR_CONFIG__: {
      token,
      ...(hostConversationId ? { conversationId: hostConversationId } : {})
    },
    sidecar: {
      conversationId: hostConversationId || null,
      getWorkspaceUris: async () => hostWorkspaceUris || [],
      fetch: (path, opts = {}) => {
        const headers = new Headers(opts.headers || {});
        headers.set('Content-Type', 'application/json');
        headers.set('X-Sidecar-Token', token);
        return track(fetch(`${base}${path}`, { ...opts, headers }));
      },
      ui: {
        toggleConversation: id => onToggleConversation?.(id)
      }
    }
  };

  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, 'Expected inline boot script');
  const scriptSource = scriptMatches[0][1];

  let pollIntervalFn = null;
  const sandbox = {
    window: windowObj,
    document: documentObj,
    navigator: {
      ...(navigatorLanguage !== null ? { language: navigatorLanguage } : {}),
      clipboard: {
        writeText: async text => {
          onClipboardWrite?.(text);
        }
      }
    },
    URLSearchParams,
    fetch: (url, opts) => track(fetch(url.startsWith('http') ? url : `${base}${url}`, opts)),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: fn => {
      pollIntervalFn = fn;
      return 1;
    },
    clearInterval: () => {}
  };

  // Validate syntax & execute inline script in isolated VM
  const compiled = new vm.Script(scriptSource, { filename: 'sidecar-ui-inline.js' });
  compiled.runInNewContext(sandbox);

  const dispatchDocClick = async (targetEl = bodyEl) => {
    for (const fn of docListeners.get('click') || []) {
      await fn({ target: targetEl, preventDefault() {}, stopPropagation() {} });
    }
  };
  const dispatchDocKeydown = async key => {
    for (const fn of docListeners.get('keydown') || []) {
      await fn({ key, preventDefault() {}, stopPropagation() {} });
    }
  };
  const tickPollInterval = async () => {
    if (pollIntervalFn) {
      await pollIntervalFn();
      await flush();
    }
  };

  return {
    elementsById,
    filterTabElements,
    windowObj,
    docListeners,
    dispatchDocClick,
    dispatchDocKeydown,
    tickPollInterval,
    flush
  };
}

test('sidecar-ui scoping, pairing prompt, full-text expand, and clear history across Aux Pane & Global Sidebar', () => withTempDir(async dir => {
  const appDataDir = join(dir, 'app_data');
  const annDir = join(appDataDir, 'annotations');
  const dbPath = join(appDataDir, 'plugin_data', 'agy-codex-bridge', 'bridge.sqlite3');
  mkdirSync(annDir, { recursive: true });

  // Seed human-readable Chinese/English conversation titles
  writeFileSync(join(annDir, `${CONV_DEFAULT}.pbtxt`), 'title:"订单结算幂等性审计与压测"\n', 'utf8');
  writeFileSync(join(annDir, `${CONV_ID}.pbtxt`), 'title:"前端工作台布局与无障碍调优"\n', 'utf8');
  writeFileSync(join(annDir, `${CONV_UNBOUND}.pbtxt`), 'title:"新开的未绑定对话"\n', 'utf8');
  writeFileSync(join(annDir, `${CONV_ACTIVE_ALT}.pbtxt`), 'title:"指定会话并行任务"\n', 'utf8');

  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath);

  // Bind CONV_ID (1 completed historical task), CONV_ACTIVE_ALT (1 active task with progress), and CONV_DEFAULT as active default (2 completed + 1 queued)
  bindConversationDirect(dbPath, CONV_ID);
  const histTask = await sendTask(dbPath, { prompt: 'Old check task', title: 'ENV-1' });
  submitResult(dbPath, { task_id: histTask.task_id, result: 'OK' });

  bindConversationDirect(dbPath, CONV_ACTIVE_ALT);
  const altQueuedTask = await sendTask(dbPath, { prompt: 'Explicit alt task', title: 'ALT-1' });

  bindConversationDirect(dbPath, CONV_DEFAULT, { label: 'Migrated from prototype' });
  const longPrompt1 = 'Full integration suite instructions:\n' + 'Step detail line. '.repeat(25);
  const longResult1 = 'Full integration suite report:\n' + 'Metric verification passed. '.repeat(25);
  const defDone1 = await sendTask(dbPath, { prompt: longPrompt1, title: 'JOB-024-A' });
  claimNextQueuedTask(dbPath);
  finalizeTaskDelivery(dbPath, altQueuedTask.task_id, { status: 'sent', error: null });
  reportProgress(dbPath, { task_id: altQueuedTask.task_id, message: '当前跑到第 2/4 步', percent: 50 });
  submitResult(dbPath, { task_id: defDone1.task_id, result: longResult1 });
  const defDone2 = await sendTask(dbPath, { prompt: 'Load Test 2', title: 'JOB-024-B' });
  submitResult(dbPath, { task_id: defDone2.task_id, result: 'Load Test 2 complete' });
  await sendTask(dbPath, { prompt: 'Queued Next', title: 'JOB-024-Q' });
  await sendTask(dbPath, { prompt: 'Alt Queued Next', title: 'ALT-Q', conversation_id: CONV_ACTIVE_ALT });

  const ui = await startBridgeWebUi({
    dbPath,
    port: 0,
    token: UI_TOKEN,
    version: '0.3.0',
    env: {
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1'
    }
  });

  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const authHeaders = { 'X-Sidecar-Token': UI_TOKEN };

    // A. Backend API check: malformed UUID query params return 400
    assert.equal(
      (await fetch(`${base}/api/status?surface=aux&host_conversation_id=not-a-uuid`, { headers: authHeaders })).status,
      400
    );
    assert.equal(
      (await fetch(`${base}/api/status?surface=sidebar&conversation_id=not-a-uuid`, { headers: authHeaders })).status,
      400
    );

    // B. Backend API check: Unbound conversation Aux Pane returns ZERO tasks/counts
    const unboundApi = await (await fetch(
      `${base}/api/status?surface=aux&host_conversation_id=${CONV_UNBOUND}`,
      { headers: authHeaders }
    )).json();
    assert.equal(unboundApi.host_conversation.is_bound, false);
    assert.equal(unboundApi.host_conversation.show_tasks, false);
    assert.equal(unboundApi.host_conversation.title, '新开的未绑定对话');
    assert.equal(unboundApi.conversation_title, '订单结算幂等性审计与压测');
    assert.equal(unboundApi.queue_counts.done, 0);
    assert.equal(unboundApi.queue_counts.queued, 0);
    assert.deepEqual(unboundApi.recent_tasks, []);

    // C. Backend API check: Authorized 1-to-1 non-default conversation directly shows ONLY its own scoped tasks (zero leakage from other conversations!)
    const idleAuthApi = await (await fetch(
      `${base}/api/status?surface=aux&host_conversation_id=${CONV_ID}`,
      { headers: authHeaders }
    )).json();
    assert.equal(idleAuthApi.host_conversation.is_default, false);
    assert.equal(idleAuthApi.host_conversation.is_authorized, true);
    assert.equal(idleAuthApi.host_conversation.show_tasks, true);
    assert.equal(idleAuthApi.queue_counts.done, 1);
    assert.equal(idleAuthApi.queue_counts.queued, 0);
    assert.equal(idleAuthApi.recent_tasks.length, 1);
    assert.equal(idleAuthApi.recent_tasks[0].conversation_id, CONV_ID);

    // D. Backend API check: Non-default authorized conversation WITH active task shows ONLY its own tasks + live progress
    const activeAltApi = await (await fetch(
      `${base}/api/status?surface=aux&host_conversation_id=${CONV_ACTIVE_ALT}`,
      { headers: authHeaders }
    )).json();
    assert.equal(activeAltApi.host_conversation.show_tasks, true);
    assert.equal(activeAltApi.queue_counts.sent, 1);
    assert.equal(activeAltApi.queue_counts.queued, 1);
    assert.equal(activeAltApi.queue_counts.done, 0);
    assert.equal(activeAltApi.active_task.progress, '当前跑到第 2/4 步');
    assert.ok(activeAltApi.recent_tasks.every(t => t.conversation_id === CONV_ACTIVE_ALT));

    // E. Client DOM execution 1: Unauthorized Aux Pane hides #task-section and supports 1-click "复制指令发给 Codex" without changing global default!
    const auxHtml = await (await fetch(`${base}/`)).text();
    const jumpedTo = [];
    const copiedTexts = [];
    const unboundDom = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_UNBOUND,
      hostWorkspaceUris: ['file:///d:/workspace/new-feature'],
      onToggleConversation: id => jumpedTo.push(id),
      onClipboardWrite: text => copiedTexts.push(text)
    });
    await unboundDom.flush();

    assert.equal(unboundDom.elementsById.get('status-headline').textContent, 'Codex Bridge');
    assert.equal(unboundDom.elementsById.get('status-dot').dataset.state, 'pending');
    assert.equal(unboundDom.elementsById.get('header-refresh-btn').hidden, true);
    assert.equal(unboundDom.elementsById.get('refresh-btn').hidden, true);
    assert.equal(unboundDom.elementsById.get('bound-conv-badge').textContent, '未配对授权');
    assert.equal(unboundDom.elementsById.get('bound-conv-title').textContent, '新开的未绑定对话');
    assert.equal(unboundDom.elementsById.get('bound-conv-desc').hidden, false);
    assert.equal(unboundDom.elementsById.get('bound-conv-uuid').textContent, '#' + CONV_UNBOUND.slice(0, 8));
    assert.equal(unboundDom.elementsById.get('bound-conv-uuid').title, CONV_UNBOUND);
    assert.equal(unboundDom.elementsById.get('task-section').hidden, true);
    assert.equal(unboundDom.elementsById.get('task-list').children.length, 0);
    assert.equal(unboundDom.elementsById.get('copy-pairing-btn').hidden, false);
    assert.equal(unboundDom.elementsById.get('copy-pairing-btn').textContent, '复制指令 · Codex');
    assert.equal(unboundDom.elementsById.get('copy-claude-pairing-btn').textContent, 'Claude');
    assert.equal(unboundDom.elementsById.get('bind-current-btn').hidden, false);
    assert.equal(unboundDom.elementsById.get('unbind-btn').hidden, true);

    // Click "复制指令 · Codex" on CONV_UNBOUND -> authorizes CONV_UNBOUND with workspace & title WITHOUT disturbing CONV_DEFAULT!
    await unboundDom.elementsById.get('copy-pairing-btn').click();
    await unboundDom.flush();
    assert.equal(copiedTexts.length, 1);
    assert.match(copiedTexts[0], /新开的未绑定对话/);
    assert.match(copiedTexts[0], /new-feature/);
    assert.match(copiedTexts[0], new RegExp(CONV_UNBOUND));
    assert.equal(unboundDom.elementsById.get('pairing-panel').hidden, false);
    assert.equal(unboundDom.elementsById.get('status-headline').textContent, 'Codex Bridge');
    assert.equal(unboundDom.elementsById.get('status-dot').dataset.state, 'healthy');
    assert.equal(unboundDom.elementsById.get('bound-conv-badge').textContent, '已授权');
    assert.equal(unboundDom.elementsById.get('bound-conv-desc').hidden, true, 'Instructional paragraph must hide once session is paired');
    assert.match(unboundDom.elementsById.get('feedback-toast').textContent, /已复制.*Codex/);

    // Global default MUST still be CONV_DEFAULT!
    const afterPairGlobal = await (await fetch(`${base}/api/status`, { headers: authHeaders })).json();
    assert.equal(afterPairGlobal.conversation_id, CONV_DEFAULT);

    // F. Client DOM execution 2: Bound Default Aux Pane shows Chinese title, short #uuid copy badge, '...' overflow menu, count-bearing filter pills, and scoped queue clear
    const boundCopied = [];
    const boundDom = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_DEFAULT,
      onClipboardWrite: t => boundCopied.push(t)
    });
    await boundDom.flush();

    assert.equal(boundDom.elementsById.get('status-headline').textContent, 'Codex Bridge');
    assert.equal(boundDom.elementsById.get('status-dot').dataset.state, 'healthy');
    assert.equal(boundDom.elementsById.get('bound-conv-badge').textContent, '★ 默认');
    assert.equal(boundDom.elementsById.get('bound-conv-desc').hidden, true);
    assert.equal(boundDom.elementsById.get('bind-current-btn').hidden, true);
    assert.equal(boundDom.elementsById.get('unbind-btn').hidden, false);
    assert.equal(boundDom.elementsById.get('bound-conv-title').textContent, '订单结算幂等性审计与压测');
    assert.equal(boundDom.elementsById.get('bound-conv-uuid').textContent, '#' + CONV_DEFAULT.slice(0, 8));
    assert.equal(boundDom.elementsById.get('bound-conv-uuid').title, CONV_DEFAULT);

    // Clicking short #uuid badge copies full 36-char UUID and shows localized toast
    await boundDom.elementsById.get('bound-conv-uuid').click();
    await boundDom.flush();
    assert.equal(boundCopied[boundCopied.length - 1], CONV_DEFAULT);
    assert.equal(boundDom.elementsById.get('feedback-toast').textContent, '已复制完整会话 UUID');

    // Aux '...' overflow menu toggles aria-expanded and closes on Escape or outside click
    const auxMoreBtn = boundDom.elementsById.get('aux-more-btn');
    const auxMoreMenu = boundDom.elementsById.get('aux-more-menu');
    assert.equal(auxMoreBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(auxMoreMenu.hidden, true);
    await auxMoreBtn.click();
    assert.equal(auxMoreBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(auxMoreMenu.hidden, false);
    await boundDom.dispatchDocKeydown('Escape');
    assert.equal(auxMoreBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(auxMoreMenu.hidden, true);
    await auxMoreBtn.click();
    assert.equal(auxMoreMenu.hidden, false);
    await boundDom.dispatchDocClick();
    assert.equal(auxMoreBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(auxMoreMenu.hidden, true);

    assert.equal(boundDom.elementsById.get('task-section').hidden, false);
    assert.equal(boundDom.elementsById.get('filter-tab-all').textContent, '全部 3');
    assert.equal(boundDom.elementsById.get('filter-tab-active').textContent, '排队/执行中 1');
    assert.equal(boundDom.elementsById.get('filter-tab-done').textContent, '已完成 2');
    assert.equal(boundDom.elementsById.get('filter-tab-cancelled').textContent, '已取消 0');
    assert.equal(boundDom.elementsById.get('filter-tab-failed').textContent, '异常/超时 0');
    assert.equal(boundDom.elementsById.get('task-list').children.length, 3);

    // Expand JOB-024-A card and verify full untruncated prompt & result render
    const jobACard = boundDom.elementsById.get('task-list').children.find(c => c.dataset.taskId === defDone1.task_id);
    assert.ok(jobACard);
    await jobACard.click();
    await boundDom.flush();
    const expandedCard = boundDom.elementsById.get('task-list').children.find(c => c.dataset.taskId === defDone1.task_id);
    assert.equal(expandedCard.dataset.expanded, 'true');
    const detailContainer = expandedCard.children.find(c => c.dataset.testid === 'task-detail-box');
    assert.ok(detailContainer);
    assert.equal(detailContainer.children[0].children[1].textContent, longPrompt1);
    assert.equal(detailContainer.children[1].children[1].textContent, longResult1);

    // Clearing queue inside CONV_DEFAULT Aux Pane must NOT cancel CONV_ACTIVE_ALT's queued task!
    await boundDom.elementsById.get('cancel-queued-btn').click();
    await boundDom.flush();
    assert.equal(boundDom.elementsById.get('filter-tab-active').textContent, '排队/执行中 0');
    assert.equal(boundDom.elementsById.get('filter-tab-cancelled').textContent, '已取消 1');

    // G. Client DOM execution 3: Left-hand Sidebar Console (/sidebar) slim header, 2-line session rows, click-to-filter, 3 row controls + '...', and clear history
    const sidebarHtml = await (await fetch(`${base}/sidebar`)).text();
    const sidebarJumps = [];
    const sidebarCopied = [];
    const sidebarDom = buildMiniDomHarness({
      html: sidebarHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: '',
      onToggleConversation: id => sidebarJumps.push(id),
      onClipboardWrite: t => sidebarCopied.push(t)
    });
    await sidebarDom.flush();

    assert.equal(sidebarDom.elementsById.get('sidebar-sessions-section').hidden, false);
    assert.equal(sidebarDom.elementsById.get('task-section').hidden, false);
    assert.equal(sidebarDom.elementsById.get('header-refresh-btn').hidden, true);
    assert.equal(sidebarDom.elementsById.get('refresh-btn').hidden, true);
    assert.equal(sidebarDom.elementsById.get('status-headline').textContent, 'Codex Bridge · 4 个活跃会话');
    assert.equal(sidebarDom.elementsById.get('filter-tab-all').textContent, '全部 6');
    assert.equal(sidebarDom.elementsById.get('filter-tab-active').textContent, '排队/执行中 2');
    assert.equal(sidebarDom.elementsById.get('filter-tab-done').textContent, '已完成 3');
    assert.equal(sidebarDom.elementsById.get('filter-tab-cancelled').textContent, '已取消 1');
    assert.equal(sidebarDom.elementsById.get('authorized-conv-list').children.length, 4);
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, true);

    // Verify 2-line session rows: ★ 默认 ONLY on CONV_DEFAULT (zero '已授权 · 一对一直连' stickers), live '⚡ 1 执行 · 1 排队' pill on CONV_ACTIVE_ALT, and 3 controls per row
    const sessionRows = sidebarDom.elementsById.get('authorized-conv-list').children;
    const defaultRow = sessionRows.find(r => r.dataset.conversationId === CONV_DEFAULT);
    const altRow = sessionRows.find(r => r.dataset.conversationId === CONV_ACTIVE_ALT);
    assert.ok(defaultRow && altRow);
    assert.ok(defaultRow.children[0].children[0].children.some(el => el.textContent === '★ 默认'));
    assert.equal(altRow.children[0].children[0].children.some(el => /已授权/.test(el.textContent)), false);
    const altActivityPill = altRow.children[0].children[0].children.find(el => el.dataset.testid === 'session-activity-pill');
    assert.ok(altActivityPill);
    assert.equal(altActivityPill.textContent, '⚡ 1 执行 · 1 排队');
    assert.equal(altRow.children[1].children.length, 3, 'Each session row must have exactly 3 controls ([打开], [复制指令], [⋯])');
    assert.equal(altRow.children[1].children[0].textContent, '打开');
    assert.equal(altRow.children[1].children[1].textContent, '复制指令');
    assert.equal(altRow.children[1].children[2].children[0].textContent, '⋯');

    // Clicking '打开' calls toggleConversation without toggling session filter; clicking #shortUuid copies full UUID without toggling filter
    await altRow.children[1].children[0].click();
    assert.deepEqual(sidebarJumps, [CONV_ACTIVE_ALT]);
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, true);
    const altUuidBtn = altRow.children[0].children[0].children.find(el => el.dataset.testid === 'session-uuid-badge');
    await altUuidBtn.click();
    await sidebarDom.flush();
    assert.equal(sidebarCopied[sidebarCopied.length - 1], CONV_ACTIVE_ALT);
    assert.equal(sidebarDom.elementsById.get('feedback-toast').textContent, '已复制完整会话 UUID');
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, true);

    // Delegated click on row with target = child button must NOT toggle session filter
    await altRow.dispatch('click', { target: altUuidBtn });
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, true);

    // Regression: arming #clear-history-btn on a filtered session MUST disarm automatically when clearing or switching session filter!
    const convIdFilterRow = sidebarDom.elementsById.get('authorized-conv-list').children.find(r => r.dataset.conversationId === CONV_ID);
    await convIdFilterRow.click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('clear-history-btn').textContent, '清理历史已完成记录 (1)');
    await sidebarDom.elementsById.get('clear-history-btn').click();
    assert.match(sidebarDom.elementsById.get('clear-history-btn').textContent, /再次点击确认清理 \(1\)/);

    // Reset filter via '显示全部会话 ×' -> disarms confirmation and updates count to (4); single click only re-arms instead of deleting!
    await sidebarDom.elementsById.get('clear-session-filter-btn').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('clear-history-btn').textContent, '清理历史已完成记录 (4)');

    // Click-to-filter session row -> highlights row, shows '显示全部会话 ×', and filters task feed & counts to CONV_ACTIVE_ALT!
    const freshAltRow = sidebarDom.elementsById.get('authorized-conv-list').children.find(r => r.dataset.conversationId === CONV_ACTIVE_ALT);
    await freshAltRow.click();
    await sidebarDom.flush();
    const filteredAltRow = sidebarDom.elementsById.get('authorized-conv-list').children.find(r => r.dataset.conversationId === CONV_ACTIVE_ALT);
    assert.equal(filteredAltRow.dataset.selected, 'true');
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, false);
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').textContent, '显示全部会话 ×');
    assert.equal(sidebarDom.elementsById.get('filter-tab-all').textContent, '全部 2');
    assert.equal(sidebarDom.elementsById.get('filter-tab-active').textContent, '排队/执行中 2');
    assert.equal(sidebarDom.elementsById.get('filter-tab-done').textContent, '已完成 0');

    // Regression: 2-second background setInterval poll MUST preserve live inline <input> & open '⋯' menu DOM nodes without detaching focus!
    await filteredAltRow.children[1].children[2].children[0].click(); // open '⋯'
    const editNoteMenuBtn = filteredAltRow.children[1].children[2].children[1].children.find(b => b.dataset.testid === 'session-edit-note-btn');
    await editNoteMenuBtn.click(); // open inline note <input>
    const rowWithEditor = sidebarDom.elementsById.get('authorized-conv-list').children.find(r => r.dataset.conversationId === CONV_ACTIVE_ALT);
    const liveNoteInput = rowWithEditor.children[0].children[2].children[0];
    assert.equal(liveNoteInput.tagName, 'INPUT');
    // Delegated click on row with target = inline <input> must NOT toggle session filter
    await rowWithEditor.dispatch('click', { target: liveNoteInput });
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, false);
    await sidebarDom.tickPollInterval();
    const rowAfterBgPoll = sidebarDom.elementsById.get('authorized-conv-list').children.find(r => r.dataset.conversationId === CONV_ACTIVE_ALT);
    assert.equal(rowAfterBgPoll, rowWithEditor, 'Background 2s poll must not replace session row DOM while inline editor is open');
    // Close inline editor via Cancel
    await rowWithEditor.children[0].children[2].children[2].click();
    await sidebarDom.flush();

    // Overflow '⋯' menu near bottom viewport edge flips upward (bottom: calc(100% + 5px), top: auto)
    const bottomRow = sidebarDom.elementsById.get('authorized-conv-list').children[0];
    const bottomMoreBtn = bottomRow.children[1].children[2].children[0];
    const bottomMoreMenu = bottomRow.children[1].children[2].children[1];
    bottomMoreBtn._rect = { left: 320, right: 348, top: 620, bottom: 644, width: 28, height: 24 };
    bottomMoreMenu._rect = { left: 172, right: 348, top: 649, bottom: 797, width: 176, height: 148 };
    await bottomMoreBtn.click();
    assert.equal(bottomMoreMenu.hidden, false);
    assert.equal(bottomRow.getAttribute('data-menu-open'), 'true');
    assert.equal(bottomMoreMenu.style.top, 'auto');
    assert.equal(bottomMoreMenu.style.bottom, 'calc(100% + 5px)');
    await sidebarDom.dispatchDocKeydown('Escape');
    assert.equal(bottomRow.getAttribute('data-menu-open'), 'false');

    // Click '显示全部会话 ×' -> resets session filter back to all 4 sessions!
    await sidebarDom.elementsById.get('clear-session-filter-btn').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, true);
    assert.equal(sidebarDom.elementsById.get('filter-tab-all').textContent, '全部 6');
    assert.equal(sidebarDom.elementsById.get('clear-history-btn').hidden, false);

    // Two-click confirmation on clear-history-btn deletes completed/cancelled history while preserving active+queued tasks!
    await sidebarDom.elementsById.get('clear-history-btn').click();
    assert.match(sidebarDom.elementsById.get('clear-history-btn').textContent, /再次点击确认清理/);
    await sidebarDom.elementsById.get('clear-history-btn').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('filter-tab-done').textContent, '已完成 0');
    assert.equal(sidebarDom.elementsById.get('filter-tab-cancelled').textContent, '已取消 0');
    assert.equal(sidebarDom.elementsById.get('filter-tab-active').textContent, '排队/执行中 2');
    assert.equal(sidebarDom.elementsById.get('clear-history-btn').hidden, true);

    // H. Idle authorized 1-to-1 Aux Pane shows green dot + '已授权' badge, hides instructional desc, and displays its own task list directly
    const idleAuthDom = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_ID
    });
    await idleAuthDom.flush();
    assert.equal(idleAuthDom.elementsById.get('status-headline').textContent, 'Codex Bridge');
    assert.equal(idleAuthDom.elementsById.get('status-dot').dataset.state, 'healthy');
    assert.equal(idleAuthDom.elementsById.get('bound-conv-badge').textContent, '已授权');
    assert.equal(idleAuthDom.elementsById.get('bound-conv-desc').hidden, true);
    assert.equal(idleAuthDom.elementsById.get('task-section').hidden, false);

    // I. Aux Pane with empty hostConversationId hides #bound-conv-uuid, #top-actions, and #aux-more-wrap cleanly while showing short guidance
    const noHostAuxDom = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: ''
    });
    await noHostAuxDom.flush();
    assert.equal(noHostAuxDom.elementsById.get('bound-conv-uuid').hidden, true);
    assert.equal(noHostAuxDom.elementsById.get('top-actions').hidden, true);
    assert.equal(noHostAuxDom.elementsById.get('aux-more-wrap').hidden, true);
    assert.equal(noHostAuxDom.elementsById.get('bound-conv-desc').hidden, false);

    // J. Sidebar row '...' menu actions: '设为默认' promotes CONV_ID, and '移除授权' on filtered row clears filter automatically
    const convIdRow = sidebarDom.elementsById.get('authorized-conv-list').children.find(r => r.dataset.conversationId === CONV_ID);
    assert.ok(convIdRow);
    const convIdMoreBtn = convIdRow.children[1].children[2].children[0];
    const convIdMoreMenu = convIdRow.children[1].children[2].children[1];
    await convIdMoreBtn.click();
    const setDefaultMenuBtn = convIdMoreMenu.children.find(b => b.dataset.testid === 'session-set-default-btn');
    assert.ok(setDefaultMenuBtn, 'Non-default session row must expose 设为默认 in overflow menu');
    await setDefaultMenuBtn.click();
    await sidebarDom.flush();
    const promotedRow = sidebarDom.elementsById.get('authorized-conv-list').children.find(r => r.dataset.conversationId === CONV_ID);
    assert.ok(promotedRow.children[0].children[0].children.some(el => el.textContent === '★ 默认'));

    await promotedRow.click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, false);
    const filteredPromotedRow = sidebarDom.elementsById.get('authorized-conv-list').children.find(r => r.dataset.conversationId === CONV_ID);
    await filteredPromotedRow.children[1].children[2].children[0].click();
    const revokeMenuBtn = filteredPromotedRow.children[1].children[2].children[1].children.find(b => b.dataset.testid === 'session-revoke-btn');
    await revokeMenuBtn.click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('clear-session-filter-btn').hidden, true);
    assert.equal(
      sidebarDom.elementsById.get('authorized-conv-list').children.some(r => r.dataset.conversationId === CONV_ID),
      false
    );
  } finally {
    await ui.close();
  }
}));

test('sidecar-ui edge cases: pins active + FIFO queued tasks above deep queues and keeps timed-out non-default tasks visible', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  let clock = 1_800_000_000;
  const storeOptions = { now: () => clock, resultTimeoutSec: 60 };

  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath, storeOptions);
  bindConversationDirect(dbPath, CONV_ACTIVE_ALT, storeOptions);
  bindConversationDirect(dbPath, CONV_DEFAULT, storeOptions);

  // 1. Task on authorized non-default CONV_ACTIVE_ALT that will transition to result_timeout
  const altTask = await sendTask(
    dbPath,
    { prompt: 'Alt explicit task', title: 'ALT-TIMEOUT', conversation_id: CONV_ACTIVE_ALT },
    storeOptions
  );
  claimNextQueuedTask(dbPath, storeOptions);
  finalizeTaskDelivery(dbPath, altTask.task_id, { status: 'sent', error: null }, storeOptions);

  // 2. Active task on CONV_DEFAULT followed by 16 FIFO queued tasks (> Aux Pane limit=15)
  clock += 30;
  const defExec = await sendTask(dbPath, { prompt: 'Currently running batch job', title: 'EXEC-NOW' }, storeOptions);
  claimNextQueuedTask(dbPath, storeOptions);
  finalizeTaskDelivery(dbPath, defExec.task_id, { status: 'sent', error: null }, storeOptions);
  for (let i = 1; i <= 16; i++) {
    clock += 1;
    await sendTask(dbPath, { prompt: `Followup ${i}`, title: `Q-${i}` }, storeOptions);
  }

  // Advance clock so altTask (65s > 60s) expires to result_timeout while defExec (35s < 60s) stays sent
  clock = 1_800_000_065;
  recordSidecarHeartbeat(dbPath, storeOptions);

  const ui = await startBridgeWebUi({
    dbPath,
    port: 0,
    token: UI_TOKEN,
    version: '0.3.0',
    env: { AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1' },
    storeOptions
  });

  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const auxHtml = await (await fetch(`${base}/`)).text();

    // Non-default authorized conversation with result_timeout keeps #task-section visible so user can cancel it
    const altDom = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_ACTIVE_ALT
    });
    await altDom.flush();
    assert.equal(altDom.elementsById.get('task-section').hidden, false);
    assert.equal(altDom.elementsById.get('status-headline').textContent, 'Codex Bridge');
    assert.equal(altDom.elementsById.get('status-dot').dataset.state, 'pending');
    assert.equal(altDom.elementsById.get('bound-conv-badge').textContent, '待处理');
    assert.equal(altDom.elementsById.get('filter-tab-failed').textContent, '异常/超时 1');
    assert.equal(altDom.elementsById.get('task-list').children.length, 1);

    // Default conversation with 1 executing + 16 queued tasks pins EXEC-NOW first, then Q-1, Q-2, ... in FIFO order
    const defDom = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_DEFAULT
    });
    await defDom.flush();
    const renderedItems = defDom.elementsById.get('task-list').children;
    assert.equal(renderedItems.length, 17);
    assert.match(renderedItems[0].children[1].textContent, /\[EXEC-NOW\]/);
    assert.match(renderedItems[1].children[1].textContent, /\[Q-1\]/);
    assert.match(renderedItems[2].children[1].textContent, /\[Q-2\]/);
    assert.match(renderedItems[16].children[1].textContent, /\[Q-16\]/);

    // Regression: when EXEC-NOW itself expires to result_timeout AND 16 newer queued tasks exist behind it,
    // EXEC-NOW (queue-blocking result_timeout) MUST stay pinned at index 0 in 'all' so user can cancel it!
    clock = 1_800_000_100; // defExec expires at t=100
    await fetch(`${base}/api/status?token=${UI_TOKEN}`); // trigger expireStaleJobs at t=100
    // Touch Q-1..Q-16 timestamps AFTER t=100 by adding Q-17..Q-18 or queuing fresh tasks on another test conv
    clock = 1_800_000_110;
    await sendTask(dbPath, { prompt: 'Followup 17', title: 'Q-17' }, storeOptions);
    await defDom.elementsById.get('refresh-btn').click();
    await defDom.flush();
    const afterExpireItems = defDom.elementsById.get('task-list').children;
    assert.match(afterExpireItems[0].children[1].textContent, /\[EXEC-NOW\]/);
    assert.equal(afterExpireItems[0].children[0].children[0].children[0].dataset.status, 'result_timeout');
  } finally {
    await ui.close();
  }
}));

test('sidecar-ui regressions: no infinite detail-fetch loop on error, clean clear-history race, session label editing, and sticky paired Aux history', () => withTempDir(async dir => {
  const appDataDir = join(dir, 'app_data');
  const annDir = join(appDataDir, 'annotations');
  const dbPath = join(appDataDir, 'plugin_data', 'agy-codex-bridge', 'bridge.sqlite3');
  mkdirSync(annDir, { recursive: true });
  writeFileSync(join(annDir, `${CONV_DEFAULT}.pbtxt`), 'title:"默认主控会话"\n', 'utf8');
  writeFileSync(join(annDir, `${CONV_ACTIVE_ALT}.pbtxt`), 'title:"并行实验会话"\n', 'utf8');

  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath);
  bindConversationDirect(dbPath, CONV_DEFAULT);

  const ui = await startBridgeWebUi({
    dbPath,
    port: 0,
    token: UI_TOKEN,
    version: '0.3.0',
    env: {
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1'
    }
  });

  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const auxHtml = await (await fetch(`${base}/`)).text();
    const sidebarHtml = await (await fetch(`${base}/sidebar`)).text();

    // 1. Pair CONV_ACTIVE_ALT in Aux Pane, set optional label ("窗口B"), run a task, and verify:
    //    - task stays visible in Aux Pane even AFTER submitResult completes!
    //    - label can also be cleared cleanly with empty string!
    const pairedAux = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_ACTIVE_ALT,
      hostWorkspaceUris: ['file:///d:/workspace/exp-runner']
    });
    await pairedAux.flush();
    await pairedAux.elementsById.get('copy-pairing-btn').click();
    await pairedAux.flush();

    // Edit optional label via '...' overflow menu -> inline Aux editor
    await pairedAux.elementsById.get('aux-more-btn').click();
    assert.equal(pairedAux.elementsById.get('aux-more-menu').hidden, false);
    await pairedAux.elementsById.get('edit-aux-label-btn').click();
    assert.equal(pairedAux.elementsById.get('aux-more-menu').hidden, true);
    pairedAux.elementsById.get('aux-label-input').value = '窗口B';
    await pairedAux.elementsById.get('save-aux-label-btn').click();
    await pairedAux.flush();
    assert.equal(pairedAux.elementsById.get('bound-conv-label').hidden, false);
    assert.equal(pairedAux.elementsById.get('bound-conv-label').textContent, '窗口B');
    assert.match(pairedAux.elementsById.get('pairing-box').textContent, /备注标签：窗口B/);

    // Dispatch & complete a 1-to-1 task on CONV_ACTIVE_ALT while Aux Pane is open
    const pairedTask = await sendTask(dbPath, {
      prompt: 'Run benchmark suite',
      title: 'BENCH-1',
      conversation_id: CONV_ACTIVE_ALT
    });
    await pairedAux.elementsById.get('refresh-btn').click();
    await pairedAux.flush();
    assert.equal(pairedAux.elementsById.get('task-section').hidden, false);

    // Complete task -> Aux Pane MUST keep #task-section visible (sticky history) so user can expand result!
    submitResult(dbPath, { task_id: pairedTask.task_id, result: 'Benchmark P99 = 4.2ms' });
    await pairedAux.elementsById.get('refresh-btn').click();
    await pairedAux.flush();
    assert.equal(pairedAux.elementsById.get('task-section').hidden, false);
    assert.equal(pairedAux.elementsById.get('filter-tab-done').textContent, '已完成 1');

    // Freshly opened Aux Pane on an authorized 1-to-1 session immediately displays its own task history!
    const freshPairedAux = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_ACTIVE_ALT
    });
    await freshPairedAux.flush();
    assert.equal(freshPairedAux.elementsById.get('status-headline').textContent, 'Codex Bridge');
    assert.equal(freshPairedAux.elementsById.get('bound-conv-badge').textContent, '已授权');
    assert.equal(freshPairedAux.elementsById.get('task-section').hidden, false);
    assert.equal(freshPairedAux.elementsById.get('filter-tab-done').textContent, '已完成 1');

    // 2. Sidebar task card displays title + optional label + workspace, and clearing label works
    const sidebarDom = buildMiniDomHarness({
      html: sidebarHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: ''
    });
    await sidebarDom.flush();
    const benchCard = sidebarDom.elementsById.get('task-list').children.find(c => c.dataset.taskId === pairedTask.task_id);
    assert.ok(benchCard);
    const convBadgeBtn = benchCard.children[0].children[0].children[2];
    assert.match(convBadgeBtn.textContent, /并行实验会话 · 窗口B · exp-runner/);

    // Clear label via API with label: "" -> removes label cleanly
    const clearLabelRes = await fetch(`${base}/api/authorize-conversation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': UI_TOKEN },
      body: JSON.stringify({ conversation_id: CONV_ACTIVE_ALT, label: '', make_default: false })
    });
    assert.equal((await clearLabelRes.json()).label, null);

    // 3. Regression: failed /api/tasks/detail MUST NOT cause an infinite fetch loop,
    //    and concurrent clear-history during in-flight detail fetch MUST NOT overwrite cleanup toast!
    let detailFetchCount = 0;
    let failDetailMode = true;
    let releaseSlowDetail = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/tasks/detail')) {
        detailFetchCount++;
        if (failDetailMode) {
          return new Response(JSON.stringify({ error: 'mock transient failure' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (releaseSlowDetail) {
          await releaseSlowDetail;
        }
      }
      return origFetch(url, opts);
    };

    try {
      await benchCard.click(); // expand -> triggers 1st detail fetch (returns 500)
      await sidebarDom.flush();
      assert.equal(detailFetchCount, 1, 'Failed detail fetch must NOT re-trigger in a tight loop');
      const expandedBench = sidebarDom.elementsById.get('task-list').children.find(c => c.dataset.taskId === pairedTask.task_id);
      assert.equal(expandedBench.dataset.expanded, 'true');

      // Collapse, switch to slow detail mode, re-expand while simultaneously running clear-history!
      await expandedBench.click();
      failDetailMode = false;
      let resolveGate;
      releaseSlowDetail = new Promise(r => { resolveGate = r; });

      const expandCardAgain = sidebarDom.elementsById.get('task-list').children.find(c => c.dataset.taskId === pairedTask.task_id);
      const clickPromise = expandCardAgain.click(); // starts slow in-flight /api/tasks/detail

      await sidebarDom.elementsById.get('clear-history-btn').click();
      await sidebarDom.elementsById.get('clear-history-btn').click();
      resolveGate(); // let in-flight detail query hit DB after DELETE (400 Unknown task ID)
      await clickPromise;
      await sidebarDom.flush();

      assert.match(sidebarDom.elementsById.get('feedback-toast').textContent, /已清理 1 条/);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await ui.close();
  }
}));

test('sidecar-ui v0.4.0: Codex chat pairing in Aux/Sidebar, three-state notify_codex board, evidence expand, and unbound isolation', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath);
  bindConversationDirect(dbPath, CONV_DEFAULT);
  bindCodexChat(dbPath, { conversation_id: CONV_DEFAULT, delivery_mode: 'poll_only' });

  // Create 3 notifications in each of the 3 states: saved, delivered_to_chat, processed_by_codex
  const nProcessed = await notifyCodex(dbPath, {
    conversation_id: CONV_DEFAULT,
    title: 'STEP-A',
    summary: 'Processed summary',
    message: 'Full processed body',
    evidence_paths: ['D:/tmp/ev-a.json']
  }, { codexCli: null });
  ackNotification(dbPath, { message_id: nProcessed.message_id, note: 'Handled by Codex' });

  const nDelivered = await notifyCodex(dbPath, {
    conversation_id: CONV_DEFAULT,
    title: 'STEP-B',
    summary: 'Delivered summary',
    evidence_paths: ['D:/tmp/ev-b1.log', 'D:/tmp/ev-b2.log']
  }, { codexCli: null });
  getNotifications(dbPath, { conversation_id: CONV_DEFAULT, mark_delivered: true });

  const nSaved = await notifyCodex(dbPath, {
    conversation_id: CONV_DEFAULT,
    title: 'STEP-C',
    summary: 'Saved summary waiting for poll',
    message: 'Detailed evidence analysis body',
    evidence_paths: ['D:/tmp/ev-c.txt']
  }, { codexCli: null });

  const ui = await startBridgeWebUi({
    dbPath,
    port: 0,
    token: UI_TOKEN,
    version: '0.4.0',
    env: { AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1' }
  });

  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const auxHtml = await (await fetch(`${base}/`)).text();
    const sidebarHtml = await (await fetch(`${base}/sidebar`)).text();

    // 1. Unbound Aux Pane leaks ZERO notification counts or notification records
    const unboundDom = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_UNBOUND
    });
    await unboundDom.flush();
    assert.equal(unboundDom.elementsById.get('notification-section').hidden, true);
    assert.equal(unboundDom.elementsById.get('notification-list').children.length, 0);

    // 2. Bound Aux Pane shows paired Codex pill, inline Codex ID pairing editor, and all 3 notification states
    const boundDom = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_DEFAULT
    });
    await boundDom.flush();
    assert.equal(boundDom.elementsById.get('bound-conv-codex').hidden, false);
    assert.match(boundDom.elementsById.get('bound-conv-codex').textContent, /仅信箱轮询/);
    assert.equal(boundDom.elementsById.get('notification-section').hidden, false);
    assert.equal(boundDom.elementsById.get('notif-count-saved').textContent, '1');
    assert.equal(boundDom.elementsById.get('notif-count-delivered').textContent, '1');
    assert.equal(boundDom.elementsById.get('notif-count-processed').textContent, '1');

    // Bind a Codex thread UUID via the Aux Pane '...' menu -> inline editor
    const targetCodexUuid = '0195f2c0-1000-7000-8000-000000000001';
    await boundDom.elementsById.get('aux-more-btn').click();
    await boundDom.elementsById.get('edit-aux-codex-btn').click();
    assert.equal(boundDom.elementsById.get('aux-more-menu').hidden, true);
    boundDom.elementsById.get('aux-codex-input').value = targetCodexUuid;
    await boundDom.elementsById.get('save-aux-codex-btn').click();
    await boundDom.flush();
    assert.match(boundDom.elementsById.get('bound-conv-codex').textContent, /0195f2c0/);

    // 3. Sidebar Console renders all 3 state pills (已保存 / 已送达聊天 / Codex 已处理), expands evidence paths, and clears processed notifications
    const sidebarDom = buildMiniDomHarness({
      html: sidebarHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: ''
    });
    await sidebarDom.flush();
    const notifCards = sidebarDom.elementsById.get('notification-list').children;
    assert.equal(notifCards.length, 3);
    const labels = notifCards.map(c => c.children[0].children[0].children[0].textContent).sort();
    assert.deepEqual(labels, ['Codex 已处理', '已保存', '已送达聊天']);

    const savedCard = notifCards.find(c => c.dataset.messageId === nSaved.message_id);
    assert.ok(savedCard);
    await savedCard.click();
    await sidebarDom.flush();
    const expandedSaved = sidebarDom.elementsById.get('notification-list').children.find(c => c.dataset.messageId === nSaved.message_id);
    assert.equal(expandedSaved.dataset.expanded, 'true');
    const detailBox = expandedSaved.children.find(c => c.dataset.testid === 'notif-detail-box');
    assert.ok(detailBox);
    assert.ok(detailBox.children.some(b => b.children[1]?.textContent === 'D:/tmp/ev-c.txt'));

    // L4: Notification detail load failure renders '重试加载' (retry-notif-detail-btn) and recovers cleanly on retry!
    let failNotifDetailOnce = true;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('/api/notifications/detail') && failNotifDetailOnce) {
        failNotifDetailOnce = false;
        return new Response(JSON.stringify({ error: 'transient notif detail error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return origFetch(url, opts);
    };
    try {
      const deliveredCard = sidebarDom.elementsById.get('notification-list').children.find(
        c => c.dataset.messageId === nDelivered.message_id
      );
      assert.ok(deliveredCard);
      await deliveredCard.click();
      await sidebarDom.flush();

      const failedCard = sidebarDom.elementsById.get('notification-list').children.find(
        c => c.dataset.messageId === nDelivered.message_id
      );
      const failedBox = failedCard.children.find(c => c.dataset.testid === 'notif-detail-box');
      const retryBtn = failedBox?.children[0]?.children.find(
        el => el.getAttribute('data-testid') === 'retry-notif-detail-btn'
      );
      assert.ok(retryBtn, 'Expected retry-notif-detail-btn on notification detail fetch failure');
      assert.equal(retryBtn.textContent, '重试加载');

      await retryBtn.click();
      await sidebarDom.flush();
      const recoveredCard = sidebarDom.elementsById.get('notification-list').children.find(
        c => c.dataset.messageId === nDelivered.message_id
      );
      const recoveredBox = recoveredCard.children.find(c => c.dataset.testid === 'notif-detail-box');
      assert.ok(recoveredBox.children.some(b => b.children[1]?.textContent.includes('D:/tmp/ev-b1.log')));
    } finally {
      globalThis.fetch = origFetch;
    }

    // Two-click clear processed notifications removes ONLY processed_by_codex, keeping saved + delivered_to_chat!
    assert.equal(sidebarDom.elementsById.get('clear-notifications-btn').hidden, false);
    await sidebarDom.elementsById.get('clear-notifications-btn').click();
    await sidebarDom.elementsById.get('clear-notifications-btn').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('notif-count-processed').textContent, '0');
    assert.equal(sidebarDom.elementsById.get('notif-count-saved').textContent, '1');
    assert.equal(sidebarDom.elementsById.get('notif-count-delivered').textContent, '1');
  } finally {
    await ui.close();
  }
}));

test('sidecar-ui v0.4.0 polish: viewport-clamped ? tooltips at 320px and Sidebar Settings + About & Updates', () => withTempDir(async dir => {
  const home = join(dir, 'home');
  const dbPath = join(dir, 'bridge.sqlite3');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath);
  bindConversationDirect(dbPath, CONV_DEFAULT);

  let mockLatestStatus = {
    status: 'up_to_date',
    channel: 'stable',
    current_version: '0.4.0',
    latest_version: '0.4.0',
    can_install: false,
    same_major: true,
    notes: '',
    message: '当前已是最新版本'
  };
  let installedCalledWith = null;

  const mockUpdateManager = {
    getCachedStatus: () => ({ ...mockLatestStatus }),
    checkNow: async ({ channel } = {}) => {
      if (channel === 'beta' && mockLatestStatus.channel !== 'beta') {
        mockLatestStatus = {
          status: 'available',
          channel: 'beta',
          current_version: '0.4.0',
          latest_version: '0.5.0-beta.1',
          prerelease: true,
          can_install: true,
          same_major: true,
          release_url: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.5.0-beta.1',
          notes: 'Beta changelog item 1',
          message: '发现新版本 v0.5.0-beta.1'
        };
      }
      return { ...mockLatestStatus };
    },
    installUpdate: async opts => {
      installedCalledWith = opts;
      mockLatestStatus = {
        ...mockLatestStatus,
        status: 'up_to_date',
        current_version: '0.5.0-beta.1',
        can_install: false,
        message: '已更新至 v0.5.0-beta.1'
      };
      return {
        installed: true,
        previous_version: '0.4.0',
        version: '0.5.0-beta.1',
        hot_reload_scheduled: true
      };
    }
  };

  const ui = await startBridgeWebUi({
    dbPath,
    home,
    port: 0,
    token: UI_TOKEN,
    version: '0.4.0',
    updateManager: mockUpdateManager,
    env: { AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1' }
  });

  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const auxHtml = await (await fetch(`${base}/`)).text();
    const sidebarHtml = await (await fetch(`${base}/sidebar`)).text();

    // 1. Narrow 320px Aux Pane: clicking '?' buttons opens tooltip clamped strictly inside [12px, 308px]
    const narrowAux = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_ACTIVE_ALT,
      viewportWidth: 320,
      viewportHeight: 600
    });
    await narrowAux.flush();

    const badgeHelpBtn = narrowAux.elementsById.get('auth-badge-help-btn');
    badgeHelpBtn._rect = { left: 294, right: 312, top: 80, bottom: 98, width: 18, height: 18 };
    await badgeHelpBtn.click();
    const pop = narrowAux.elementsById.get('help-popover');
    assert.equal(pop.hidden, false);
    assert.match(pop.textContent, /白名单/);
    const rightClampedLeft = parseInt(pop.style.left, 10);
    assert.ok(rightClampedLeft >= 12, `Expected left >= 12, got ${rightClampedLeft}`);
    assert.ok(rightClampedLeft + 276 <= 308, `Expected right edge <= 308 on 320px viewport, got ${rightClampedLeft + 276}`);
    await badgeHelpBtn.click();
    assert.equal(pop.hidden, true);

    // Far-left button also clamps >= 12px
    badgeHelpBtn._rect = { left: 2, right: 20, top: 40, bottom: 58, width: 18, height: 18 };
    await badgeHelpBtn.click();
    assert.equal(pop.hidden, false);
    assert.match(pop.textContent, /白名单/);
    const leftClampedLeft = parseInt(pop.style.left, 10);
    assert.equal(leftClampedLeft, 12);

    // Clicking same '?' button again toggles popover closed
    await badgeHelpBtn.click();
    assert.equal(pop.hidden, true);

    // 2. Sidebar Console -> Settings tab: modify timeout, Stop Hook, MCP auto-allow, channel, check & install update
    const sidebarDom = buildMiniDomHarness({
      html: sidebarHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: ''
    });
    await sidebarDom.flush();

    // Verify Sidebar session row 3-control bar ([打开], [复制指令], [⋯]) and '...' menu items
    const firstSessionRow = sidebarDom.elementsById.get('authorized-conv-list').children[0];
    assert.equal(firstSessionRow.children[1].children[0].textContent, '打开');
    assert.equal(firstSessionRow.children[1].children[1].textContent, '复制指令');
    const rowMoreWrap = firstSessionRow.children[1].children[2];
    const rowMoreBtn = rowMoreWrap.children[0];
    const rowMoreMenu = rowMoreWrap.children[1];
    assert.equal(rowMoreBtn.textContent, '⋯');
    assert.equal(rowMoreMenu.hidden, true);
    await rowMoreBtn.click();
    assert.equal(rowMoreMenu.hidden, false);
    assert.equal(rowMoreBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(rowMoreMenu.children[0].textContent, '复制 Claude Code 指令');
    assert.equal(rowMoreMenu.children[1].textContent, '修改备注');
    assert.equal(rowMoreMenu.children[2].textContent, '手动配对 ID');
    assert.equal(rowMoreMenu.children[rowMoreMenu.children.length - 1].textContent, '移除授权');
    await sidebarDom.dispatchDocKeydown('Escape');
    assert.equal(rowMoreMenu.hidden, true);
    assert.equal(rowMoreBtn.getAttribute('aria-expanded'), 'false');

    // Switch to Settings tab
    assert.equal(sidebarDom.elementsById.get('settings-view').hidden, true);
    await sidebarDom.elementsById.get('nav-tab-settings').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('settings-view').hidden, false);
    assert.equal(sidebarDom.elementsById.get('sidebar-sessions-section').hidden, true);
    assert.equal(sidebarDom.elementsById.get('task-section').hidden, true);

    // Factory default timeout is 1800s ('30 分钟（默认）'); verify changing to 900s ('15 分钟') then 'custom' (45 minutes = 2700s)
    assert.equal(getBridgeSettings(dbPath).default_timeout_sec, 1800);
    assert.equal(sidebarDom.elementsById.get('setting-timeout-select').value, '1800');
    const opt900 = sidebarDom.elementsById.get('setting-timeout-select').options.find(o => o.value === '900');
    const opt1800 = sidebarDom.elementsById.get('setting-timeout-select').options.find(o => o.value === '1800');
    assert.equal(opt900.textContent, '15 分钟');
    assert.equal(opt1800.textContent, '30 分钟（默认）');

    await sidebarDom.elementsById.get('setting-timeout-select').change('900');
    await sidebarDom.flush();
    assert.equal(getBridgeSettings(dbPath).default_timeout_sec, 900);
    assert.equal(sidebarDom.elementsById.get('setting-timeout-custom-row').hidden, true);

    await sidebarDom.elementsById.get('setting-timeout-select').change('custom');
    assert.equal(sidebarDom.elementsById.get('setting-timeout-custom-row').hidden, false);
    sidebarDom.elementsById.get('setting-timeout-custom-input').value = '45';
    sidebarDom.elementsById.get('setting-timeout-custom-unit').value = '60';
    await sidebarDom.elementsById.get('save-custom-timeout-btn').click();
    await sidebarDom.elementsById.get('setting-stop-hook-toggle').click();
    await sidebarDom.elementsById.get('auto-install-updates-toggle').click();
    await sidebarDom.flush();

    const storedSettings = getBridgeSettings(dbPath);
    assert.equal(storedSettings.default_timeout_sec, 2700);
    assert.equal(sidebarDom.elementsById.get('setting-timeout-select').value, 'custom');
    assert.equal(storedSettings.stop_hook_enabled, false);
    assert.equal(storedSettings.auto_install_updates, true);

    // Check updates on Stable -> '当前已是最新版本'
    await sidebarDom.elementsById.get('check-updates-btn').click();
    await sidebarDom.flush();
    assert.match(sidebarDom.elementsById.get('update-status-text').textContent, /当前已是最新版本/);
    assert.equal(sidebarDom.elementsById.get('install-update-btn').hidden, true);

    // Switch channel to Beta -> auto-triggers update check -> reveals '立即更新 v0.5.0-beta.1' + badge dot
    await sidebarDom.elementsById.get('update-channel-select').change('beta');
    await sidebarDom.flush();
    assert.equal(getBridgeSettings(dbPath).update_channel, 'beta');
    assert.equal(sidebarDom.elementsById.get('settings-update-dot').hidden, false);
    assert.equal(sidebarDom.elementsById.get('install-update-btn').hidden, false);
    assert.match(sidebarDom.elementsById.get('install-update-btn').textContent, /0\.5\.0-beta\.1/);
    assert.equal(sidebarDom.elementsById.get('update-notes-box').hidden, false);

    // Click '立即更新' -> invokes installUpdate with expectedVersion AND requireIdle: true (M7)
    assert.equal(sidebarDom.elementsById.get('update-release-link').hidden, false);
    assert.match(sidebarDom.elementsById.get('update-release-link').href, /^https:\/\/github\.com\//i);
    await sidebarDom.elementsById.get('install-update-btn').click();
    await sidebarDom.flush();
    assert.equal(installedCalledWith?.expectedVersion, '0.5.0-beta.1');
    assert.equal(installedCalledWith?.requireIdle, true);
    assert.equal(sidebarDom.elementsById.get('install-update-btn').hidden, true);

    // L4: Non-GitHub or javascript: release_url MUST be rejected and hidden on updateReleaseLink
    mockLatestStatus = {
      status: 'available',
      channel: 'beta',
      current_version: '0.5.0-beta.1',
      latest_version: '0.5.0-beta.2',
      prerelease: true,
      can_install: true,
      same_major: true,
      release_url: 'javascript:alert(1)',
      notes: 'Malicious link test',
      message: '发现新版本 v0.5.0-beta.2'
    };
    await sidebarDom.elementsById.get('check-updates-btn').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('update-release-link').hidden, true);
    assert.equal(sidebarDom.elementsById.get('update-release-link').href.includes('javascript:'), false);
  } finally {
    await ui.close();
  }
}));

test('sidecar-ui onboarding & doctor: 0-session 3-step SVG guide in Sidebar/Aux, Codex new-chat hint, and Settings Doctor card', () => withTempDir(async dir => {
  const home = join(dir, 'home');
  const codexHome = join(home, '.codex');
  const dbPath = join(dir, 'bridge.sqlite3');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath);

  let doctorCallCount = 0;
  const mockDoctorFn = () => {
    doctorCallCount++;
    return {
      ok: true,
      overall: 'warn',
      version: '0.4.0',
      checked_at: 1800000000,
      summary: { pass: 5, warn: 1, fail: 0, total: 6 },
      checks: [
        { id: 'node_runtime', title: 'Node 运行环境与 node:sqlite', status: 'pass', summary: 'Node v24.x 正常', detail: '内置 node:sqlite 正常' },
        { id: 'sqlite_db', title: 'SQLite 状态数据库读写', status: 'pass', summary: 'WAL 正常', detail: dbPath },
        { id: 'sidecar_heartbeat', title: 'Sidecar 后台服务心跳', status: 'pass', summary: '在线健康', detail: '心跳活跃' },
        { id: 'agentapi', title: 'Antigravity 投递通道 (language_server / agentapi)', status: 'pass', summary: '已定位', detail: 'language_server' },
        { id: 'codex_config', title: 'Codex MCP 配置 (config.toml)', status: 'pass', summary: '已就绪', detail: join(codexHome, 'config.toml') },
        { id: 'codex_cli', title: '本地 Codex CLI / Desktop 探测', status: 'warn', summary: '未探测到 codex CLI', detail: '任务派发不受影响' }
      ]
    };
  };

  const ui = await startBridgeWebUi({
    dbPath,
    home,
    codexHome,
    port: 0,
    token: UI_TOKEN,
    version: '0.4.0',
    doctorFn: mockDoctorFn,
    env: { AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1' }
  });

  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const auxHtml = await (await fetch(`${base}/`)).text();
    const sidebarHtml = await (await fetch(`${base}/sidebar`)).text();

    // Verify 3-step SVG onboarding markup & beginner Codex new-chat reminder exist in HTML with zero innerHTML
    assert.match(sidebarHtml, /id="onboarding-guide-card"/);
    assert.match(sidebarHtml, /<svg[^>]*class="ptmod-codex-bridge-onboard-svg"/);
    assert.match(sidebarHtml, /① 双端配置已就绪 ✓/);
    assert.match(sidebarHtml, /② 在目标对话点「复制指令 · Codex」/);
    assert.match(sidebarHtml, /③ 去 Codex 点「新建对话」粘贴发送/);
    assert.match(sidebarHtml, /首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config\.toml 的 codex_bridge 工具/);
    assert.equal(sidebarHtml.includes('innerHTML'), false);

    // 1. Global Sidebar Console with 0 authorized sessions displays onboarding card on Console tab, hides on Settings tab
    const sidebarDom = buildMiniDomHarness({
      html: sidebarHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: ''
    });
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('onboarding-guide-card').hidden, false);

    // Switch to Settings tab -> hides onboarding card and automatically runs Doctor check!
    await sidebarDom.elementsById.get('nav-tab-settings').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('onboarding-guide-card').hidden, true);
    assert.equal(doctorCallCount, 1);
    assert.match(sidebarDom.elementsById.get('doctor-overall-pill').textContent, /5 正常 · 1 注意/);
    assert.equal(sidebarDom.elementsById.get('doctor-check-list').children.length, 6);
    assert.equal(sidebarDom.elementsById.get('doctor-check-list').children[5].getAttribute('data-check-status'), 'warn');

    // Click '↻ 重新自检' -> re-runs Doctor and shows toast
    await sidebarDom.elementsById.get('run-doctor-btn').click();
    await sidebarDom.flush();
    assert.equal(doctorCallCount, 2);
    assert.match(sidebarDom.elementsById.get('feedback-toast').textContent, /环境自检完成/);

    // Switch back to Console tab while still 0 sessions -> onboarding card reappears
    await sidebarDom.elementsById.get('nav-tab-console').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('onboarding-guide-card').hidden, false);

    // 2. Brand-new 0-session Aux Pane shows onboarding card, then hides it automatically once paired!
    const firstRunAux = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_UNBOUND
    });
    await firstRunAux.flush();
    assert.equal(firstRunAux.elementsById.get('onboarding-guide-card').hidden, false);

    await firstRunAux.elementsById.get('copy-pairing-btn').click();
    await firstRunAux.flush();
    assert.equal(firstRunAux.elementsById.get('onboarding-guide-card').hidden, true);
    assert.equal(firstRunAux.elementsById.get('pairing-panel').hidden, false);

    // Refresh Sidebar -> now has 1 authorized session -> onboarding card hides in Sidebar too!
    await sidebarDom.elementsById.get('header-refresh-btn').click();
    await sidebarDom.flush();
    assert.equal(sidebarDom.elementsById.get('onboarding-guide-card').hidden, true);

    // Another unauthorized Aux Pane when >= 1 session already exists globally does NOT show 0-session onboarding card
    const secondAux = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_ACTIVE_ALT
    });
    await secondAux.flush();
    assert.equal(secondAux.elementsById.get('onboarding-guide-card').hidden, true);
  } finally {
    await ui.close();
  }
}));

test('sidecar-ui v0.5.0: bilingual auto/zh-CN/en switching, POST /api/ping 4-hop e2e, Attachment Cards, ask_codex cards, and Claude Code pairing', () => withTempDir(async dir => {
  const home = join(dir, 'home');
  const codexHome = join(home, '.codex');
  const dbPath = join(dir, 'plugin_data', 'bridge.sqlite3');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath);

  bindConversationDirect(dbPath, CONV_DEFAULT);
  bindCodexChat(dbPath, { conversation_id: CONV_DEFAULT, delivery_mode: 'poll_only' });

  // 1. Seed a >32KB prompt + >600KB result task (auto-offloaded attachments), a Claude Code task, a saved notification, and ask_codex records
  const bigPrompt = 'PromptHeaderLine\n' + 'P'.repeat(34_000) + '\nPromptTailLine';
  const bigResult = 'ResultHeaderLine\n' + 'R'.repeat(610_000) + '\nResultTailLine';
  const codexBigTask = await sendTask(dbPath, {
    prompt: bigPrompt,
    title: 'BIG-PAYLOAD-TASK',
    conversation_id: CONV_DEFAULT
  });
  submitResult(dbPath, { task_id: codexBigTask.task_id, result: bigResult });

  const claudeTask = await sendTask(dbPath, {
    prompt: 'Review architecture from Claude Code',
    title: 'CLAUDE-TASK',
    client: 'claude-code',
    conversation_id: CONV_DEFAULT
  });
  submitResult(dbPath, { task_id: claudeTask.task_id, result: 'Claude task done' });

  await notifyCodex(dbPath, {
    conversation_id: CONV_DEFAULT,
    title: 'NOTIF-BILINGUAL',
    summary: 'Saved notification for bilingual check'
  }, { codexCli: null });

  const askDone = await askCodex(dbPath, {
    prompt: 'Inspect concurrency lock safety',
    title: 'ASK-PEER-1',
    conversation_id: CONV_DEFAULT,
    session_mode: 'ephemeral',
    sandbox: 'read-only',
    cwd: dir
  }, {
    execCodexFn: async () => ({
      ok: true,
      status: 'done',
      response: 'Mutex invariants verified.',
      codexSessionId: null,
      durationMs: 142
    })
  });

  const unboundAsk = await askCodex(dbPath, {
    prompt: 'Check unbound session ask visibility',
    title: 'ASK-UNBOUND-1',
    conversation_id: CONV_UNBOUND,
    session_mode: 'ephemeral',
    sandbox: 'read-only',
    cwd: dir
  }, {
    execCodexFn: async () => ({
      ok: true,
      status: 'done',
      response: 'Unbound ask visible.',
      codexSessionId: null,
      durationMs: 55
    })
  });

  let pingCalls = [];
  let pendingPingGate = null;
  const mockPingFn = async opts => {
    pingCalls.push(opts);
    if (pendingPingGate) {
      await pendingPingGate;
    }
    return {
      ok: true,
      overall: 'pass',
      conversation_id: opts.conversation_id || null,
      total_latency_ms: 18.4,
      checked_at: 1800000000,
      summary: { pass: 3, warn: 0, fail: 0, skipped: 1, total: 4 },
      hops: [
        {
          id: 'sidecar_db',
          title: 'Sidecar <-> SQLite 状态库',
          title_en: 'Sidecar <-> SQLite WAL',
          status: 'pass',
          skipped: false,
          latency_ms: 1.2,
          summary: 'WAL 读写往返正常',
          summary_en: 'WAL round-trip OK',
          detail: dbPath,
          detail_en: dbPath
        },
        {
          id: 'agentapi',
          title: 'Antigravity 投递通道 (agentapi)',
          title_en: 'Antigravity Delivery (agentapi)',
          status: 'pass',
          skipped: false,
          latency_ms: 2.1,
          summary: '投递可执行文件已就绪',
          summary_en: 'Delivery binary verified & executable',
          detail: 'language_server',
          detail_en: 'language_server'
        },
        {
          id: 'codex',
          title: 'OpenAI Codex 连通性',
          title_en: 'OpenAI Codex Connectivity',
          status: 'pass',
          skipped: false,
          latency_ms: 14.5,
          summary: 'MCP 配置与 CLI 正常 (codex-cli 0.174.0)',
          summary_en: 'MCP config & CLI ready (codex-cli 0.174.0)',
          detail: 'codex',
          detail_en: 'codex'
        },
        {
          id: 'claude_code',
          title: 'Claude Code 兼容层',
          title_en: 'Claude Code Compatibility',
          status: 'not_installed',
          skipped: true,
          installed: false,
          latency_ms: 0.6,
          summary: '未安装 Claude Code（已跳过）',
          summary_en: 'Claude Code not installed (skipped)',
          detail: '可选客户端',
          detail_en: 'Optional peer client; skipped cleanly on Codex-only hosts.'
        }
      ]
    };
  };

  const ui = await startBridgeWebUi({
    dbPath,
    home,
    codexHome,
    port: 0,
    token: UI_TOKEN,
    version: '0.5.0-beta.1',
    pingFn: mockPingFn,
    env: { AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1' }
  });

  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const authHeaders = { 'X-Sidecar-Token': UI_TOKEN, 'Content-Type': 'application/json' };
    const auxHtml = await (await fetch(`${base}/`)).text();
    const sidebarHtml = await (await fetch(`${base}/sidebar`)).text();
    assert.equal(auxHtml.includes('innerHTML'), false);
    assert.equal(sidebarHtml.includes('innerHTML'), false);

    // Verify GET /api/state alias exposes settings.ui_language, ask_counts, recent_asks, attachments, and client_kind
    const stateJson = await (await fetch(`${base}/api/state`, { headers: authHeaders })).json();
    assert.equal(stateJson.settings.ui_language, 'auto');
    assert.equal(stateJson.ask_counts.done, 2);
    assert.ok(stateJson.recent_asks.some(a => a.ask_id === askDone.ask_id));

    // 3. Verify GET /api/attachment rejects path traversal and serves verified content
    const badTraversal = await fetch(`${base}/api/attachment?id=../../package.json`, { headers: authHeaders });
    assert.equal(badTraversal.status, 400);
    const missingAtt = await fetch(`${base}/api/attachment?id=att_000000000000000000000000`, { headers: authHeaders });
    assert.equal(missingAtt.status, 404);

    // 4. Open Sidebar with navigator.language = 'en-US' under default ui_language = 'auto' -> resolves to English!
    const clipboardItems = [];
    const enSidebar = buildMiniDomHarness({
      html: sidebarHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: '',
      navigatorLanguage: 'en-US',
      onClipboardWrite: t => clipboardItems.push(t)
    });
    await enSidebar.flush();

    assert.equal(enSidebar.elementsById.get('status-headline').textContent, 'Codex Bridge · 1 Session');
    assert.equal(enSidebar.elementsById.get('nav-tab-console').textContent, 'Console');
    assert.equal(enSidebar.elementsById.get('header-ping-btn').textContent, '⚡ Ping');
    assert.equal(enSidebar.elementsById.get('filter-tab-all').textContent, 'All 2');
    assert.equal(enSidebar.elementsById.get('filter-tab-active').textContent, 'Active 0');
    assert.equal(enSidebar.elementsById.get('filter-tab-done').textContent, 'Done 2');
    assert.equal(enSidebar.elementsById.get('filter-tab-cancelled').textContent, 'Cancelled 0');
    assert.equal(enSidebar.elementsById.get('filter-tab-failed').textContent, 'Failed 0');
    const enRow = enSidebar.elementsById.get('authorized-conv-list').children[0];
    assert.equal(enRow.children[1].children[0].textContent, 'Open');
    assert.equal(enRow.children[1].children[1].textContent, 'Copy Prompt');
    assert.equal(enRow.children[1].children[2].children[1].children[0].textContent, 'Copy for Claude Code');

    // [LOW-4] Clicking Sidebar `⋯` -> `Copy for Claude Code` posts client: 'claude-code' to /api/authorize-conversation!
    await enRow.children[1].children[2].children[0].click(); // open ⋯ menu
    await enRow.children[1].children[2].children[1].children[0].click(); // click Copy for Claude Code
    await enSidebar.flush();
    assert.equal(enSidebar.elementsById.get('pairing-panel').hidden, false);
    assert.equal(
      getStatus(dbPath).authorized_conversations.find(c => c.conversation_id === CONV_DEFAULT)?.client_kind,
      'claude-code'
    );
    assert.equal(enSidebar.elementsById.get('notif-label-saved').textContent, 'Saved');
    assert.equal(enSidebar.elementsById.get('notif-label-delivered').textContent, 'Delivered to Chat');
    assert.equal(enSidebar.elementsById.get('notif-label-processed').textContent, 'Processed by Codex');
    assert.equal(enSidebar.elementsById.get('notification-list').children[0].children[0].children[0].children[0].textContent, 'Saved');
    const enNotifDeliveryNote = enSidebar.elementsById.get('notification-list').children[0].children.find(
      c => c.className === 'ptmod-codex-bridge-task-sub'
    );
    assert.ok(enNotifDeliveryNote, 'Expected localized delivery note on notification card');
    assert.match(enNotifDeliveryNote.textContent, /^Delivery note: .*Saved/);
    assert.equal(/[\u4e00-\u9fff]/.test(enNotifDeliveryNote.textContent), false, 'English delivery note must contain zero Chinese text');

    // Verify ask_codex cards render with Agy → Codex badge in Sidebar
    const askCards = enSidebar.elementsById.get('ask-list').children;
    assert.equal(askCards.length, 2);
    assert.equal(askCards[0].children[0].children[0].children[1].textContent, 'Agy → Codex');

    // Verify Claude Code vs Codex client_kind badges on task cards
    const renderedTaskCards = enSidebar.elementsById.get('task-list').children;
    const claudeCard = renderedTaskCards.find(c => c.dataset.taskId === claudeTask.task_id);
    assert.ok(claudeCard.children[0].children[0].children.some(el => el.textContent === 'Claude Code → Agy'));
    const bigCard = renderedTaskCards.find(c => c.dataset.taskId === codexBigTask.task_id);
    assert.ok(bigCard.children[0].children[0].children.some(el => el.textContent === 'Codex → Agy'));

    // 5. Expand big-payload task -> renders interactive Attachment Cards -> click Load Full Content & SHA-256 copy!
    await bigCard.click();
    await enSidebar.flush();
    const expandedBig = enSidebar.elementsById.get('task-list').children.find(c => c.dataset.taskId === codexBigTask.task_id);
    const detailBox = expandedBig.children.find(c => c.dataset.testid === 'task-detail-box');
    const attBlock = detailBox.children.find(c => c.dataset.testid === 'attachment-list-block');
    assert.ok(attBlock, 'Expected attachment-list-block inside expanded task-detail-box');
    const attCards = attBlock.children[1].children;
    assert.equal(attCards.length, 2); // offloaded >32KB prompt + offloaded >64KB result

    const promptAttCard = attCards[0];
    const expandAttBtn = promptAttCard.children[0].children[1].children[0];
    assert.equal(expandAttBtn.textContent, 'Load Full Content');
    await expandAttBtn.click();
    await enSidebar.flush();

    const refreshedBig = enSidebar.elementsById.get('task-list').children.find(c => c.dataset.taskId === codexBigTask.task_id);
    const refreshedAttCard = refreshedBig.children.find(c => c.dataset.testid === 'task-detail-box')
      .children.find(c => c.dataset.testid === 'attachment-list-block').children[1].children[0];
    const attPre = refreshedAttCard.children.find(c => c.dataset.testid === 'attachment-content-pre');
    assert.ok(attPre, 'Expected full attachment content <pre> after clicking Load Full Content');
    assert.equal(attPre.textContent, bigPrompt);

    // Click Copy Full Content on >600KB result attachment -> fetches untruncated >512KB content!
    const resultAttCard = refreshedBig.children.find(c => c.dataset.testid === 'task-detail-box')
      .children.find(c => c.dataset.testid === 'attachment-list-block').children[1].children[1];
    const copyFullResultBtn = resultAttCard.children[0].children[1].children[1];
    assert.equal(copyFullResultBtn.textContent, 'Copy Full Content');
    await copyFullResultBtn.click();
    await enSidebar.flush();
    assert.equal(clipboardItems[clipboardItems.length - 1], bigResult);

    // 6. Click One-Click Connectivity Ping in Sidebar -> async POST /api/ping never blocks concurrent GET /api/status, and renders 4 hops (claude_code = Skipped, overall = PASS)!
    let releasePingGate;
    pendingPingGate = new Promise(r => { releasePingGate = r; });
    const pingClickPromise = enSidebar.elementsById.get('header-ping-btn').click();
    await new Promise(r => setTimeout(r, 15));
    const concurrentStatusRes = await fetch(`${base}/api/status`, { headers: authHeaders });
    assert.equal(concurrentStatusRes.status, 200, 'GET /api/status must respond immediately while async POST /api/ping is in flight');
    releasePingGate();
    pendingPingGate = null;
    await pingClickPromise;
    await enSidebar.flush();
    assert.equal(pingCalls.length, 1);
    assert.equal(enSidebar.elementsById.get('ping-result-panel').hidden, false);
    assert.equal(enSidebar.elementsById.get('ping-overall-pill').textContent, 'PASS');
    const hopRows = enSidebar.elementsById.get('ping-hop-list').children;
    assert.equal(hopRows.length, 4);
    assert.equal(hopRows[3].getAttribute('data-hop-id'), 'claude_code');
    assert.equal(hopRows[3].getAttribute('data-hop-status'), 'not_installed');
    assert.equal(hopRows[3].children[1].children[1].textContent, 'Skipped');

    // 7. Aux Pane in English: copy Claude Code pairing prompt -> English prompt without CODEX_THREAD_ID boilerplate!
    const enAux = buildMiniDomHarness({
      html: auxHtml,
      base,
      token: UI_TOKEN,
      hostConversationId: CONV_UNBOUND,
      navigatorLanguage: 'en-US',
      onClipboardWrite: t => clipboardItems.push(t)
    });
    await enAux.flush();
    assert.equal(enAux.elementsById.get('copy-pairing-btn').textContent, 'Copy · Codex');
    assert.equal(enAux.elementsById.get('copy-claude-pairing-btn').textContent, 'Claude');
    assert.equal(enAux.elementsById.get('edit-aux-label-btn').textContent, 'Edit Note');
    assert.equal(enAux.elementsById.get('bind-current-btn').textContent, 'Set as Default');
    await enAux.elementsById.get('bound-conv-uuid').click();
    await enAux.flush();
    assert.equal(clipboardItems[clipboardItems.length - 1], CONV_UNBOUND);
    assert.equal(enAux.elementsById.get('feedback-toast').textContent, 'Copied full session UUID');
    // Unbound Aux Pane keeps tasks/notifications hidden while displaying CONV_UNBOUND's own ask_codex delegation!
    assert.equal(enAux.elementsById.get('task-section').hidden, true);
    assert.equal(enAux.elementsById.get('notification-section').hidden, true);
    assert.equal(enAux.elementsById.get('ask-section').hidden, false);
    assert.equal(enAux.elementsById.get('ask-list').children[0].dataset.askId, unboundAsk.ask_id);

    await enAux.elementsById.get('copy-claude-pairing-btn').click();
    await enAux.flush();
    const copiedClaudeEn = clipboardItems[clipboardItems.length - 1];
    assert.match(copiedClaudeEn, /Connect to the following Antigravity session 1-to-1.*Claude Code/);
    assert.equal(copiedClaudeEn.includes('CODEX_THREAD_ID'), false);
    assert.equal(enAux.elementsById.get('bound-conv-codex').textContent, '⇄ Claude Code');

    // Live language switch on Aux header while #pairing-panel is open re-translates #pairing-box immediately!
    await enAux.elementsById.get('header-lang-select').change('zh-CN');
    await enAux.flush();
    assert.match(enAux.elementsById.get('pairing-box').textContent, /请在 Claude Code 中通过/);
    await enAux.elementsById.get('header-lang-select').change('en');
    await enAux.flush();
    assert.match(enAux.elementsById.get('pairing-box').textContent, /Connect to the following Antigravity session/);

    // Clicking Copy · Codex switches client attribution back from claude-code to codex
    await enAux.elementsById.get('copy-pairing-btn').click();
    await enAux.flush();
    assert.equal(enAux.elementsById.get('bound-conv-codex').hidden, true);

    // 8. Switch ui_language to 'zh-CN' via Settings language selector -> persists in SQLite and switches UI & copied prompts to Chinese!
    // [LOW-2] Verify pairing-panel & ping-result-panel are visible before switching tabs, survive refresh poll, and hide on tab click!
    assert.equal(enSidebar.elementsById.get('pairing-panel').hidden, false);
    assert.equal(enSidebar.elementsById.get('ping-result-panel').hidden, false);
    await enSidebar.elementsById.get('refresh-btn').click();
    await enSidebar.flush();
    assert.equal(enSidebar.elementsById.get('pairing-panel').hidden, false, 'Background/refresh status poll must NOT hide pairing-panel');
    assert.equal(enSidebar.elementsById.get('ping-result-panel').hidden, false, 'Background/refresh status poll must NOT hide ping-result-panel');
    // Note: CONV_UNBOUND was also authorized in step 7 above, so Sidebar now shows 2 Sessions (plural) in English!
    assert.equal(enSidebar.elementsById.get('status-headline').textContent, 'Codex Bridge · 2 Sessions');

    await enSidebar.elementsById.get('nav-tab-settings').click();
    await enSidebar.flush();
    assert.equal(enSidebar.elementsById.get('pairing-panel').hidden, true, 'Switching to Settings tab must hide pairing-panel');
    assert.equal(enSidebar.elementsById.get('ping-result-panel').hidden, true, 'Switching to Settings tab must hide ping-result-panel');
    const enOpt900 = enSidebar.elementsById.get('setting-timeout-select').options.find(o => o.value === '900');
    const enOpt1800 = enSidebar.elementsById.get('setting-timeout-select').options.find(o => o.value === '1800');
    assert.equal(enOpt900.textContent, '15 min');
    assert.equal(enOpt1800.textContent, '30 min (Default)');
    await enSidebar.elementsById.get('setting-language-select').change('zh-CN');
    await enSidebar.flush();
    assert.equal(enSidebar.elementsById.get('ping-result-panel').hidden, true, 'Locale re-render must keep dismissed ping-result-panel hidden');
    assert.equal(getBridgeSettings(dbPath).ui_language, 'zh-CN');
    assert.equal(enSidebar.elementsById.get('status-headline').textContent, 'Codex Bridge · 2 个活跃会话');
    assert.equal(enSidebar.elementsById.get('header-ping-btn').textContent, '⚡ 连通测试');
    assert.equal(enSidebar.elementsById.get('ping-overall-pill').textContent, '全部连通 (PASS)');
    assert.equal(enSidebar.elementsById.get('ping-hop-list').children[3].children[1].children[1].textContent, '未安装(已跳过)');

    // Re-open ping-result-panel while on Settings, then click Console tab -> hides ping-result-panel!
    await enSidebar.elementsById.get('header-ping-btn').click();
    await enSidebar.flush();
    assert.equal(enSidebar.elementsById.get('ping-result-panel').hidden, false);
    await enSidebar.elementsById.get('nav-tab-console').click();
    await enSidebar.flush();
    assert.equal(enSidebar.elementsById.get('ping-result-panel').hidden, true, 'Switching to Console tab must hide ping-result-panel');

    // Refresh Aux Pane -> picks up persisted ui_language = 'zh-CN' even though navigatorLanguage is 'en-US'!
    await enAux.elementsById.get('refresh-btn').click();
    await enAux.flush();
    assert.equal(enAux.elementsById.get('copy-pairing-btn').textContent, '复制指令 · Codex');
    assert.equal(enAux.elementsById.get('copy-claude-pairing-btn').textContent, 'Claude');
    assert.equal(enAux.elementsById.get('edit-aux-label-btn').textContent, '修改会话备注');
  } finally {
    await ui.close();
  }

  // [MEDIUM-8] Verify default startBridgeWebUi GET /api/doctor uses async runBridgeDoctorAsync without blocking concurrent HTTP requests!
  const asyncDocUi = await startBridgeWebUi({
    dbPath,
    port: 0,
    token: UI_TOKEN,
    home: join(dir, 'isolated-doc-ui-home'),
    env: { AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1', PATH: '', Path: '' }
  });
  try {
    const docBase = `http://127.0.0.1:${asyncDocUi.port}`;
    const docHeaders = { 'X-Sidecar-Token': UI_TOKEN };
    const [docRes, stRes] = await Promise.all([
      fetch(`${docBase}/api/doctor`, { headers: docHeaders }),
      fetch(`${docBase}/api/status`, { headers: docHeaders })
    ]);
    assert.equal(docRes.status, 200);
    assert.equal(stRes.status, 200);
    const docJson = await docRes.json();
    assert.ok(Array.isArray(docJson.checks));
    assert.ok(docJson.checks.some(c => c.id === 'node_runtime'));
  } finally {
    await asyncDocUi.close();
  }
}));

test('sidecar-ui v0.5.0-beta.2: fixed toast, safe Markdown release notes, top update banner, and one-shot queue-idle update when busy', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  initializeStore(dbPath);
  recordSidecarHeartbeat(dbPath);
  bindConversationDirect(dbPath, CONV_DEFAULT);

  // Put 1 task in 'sent' (running) and 1 task in 'queued'
  const runningTask = await sendTask(dbPath, { prompt: 'Running experiment', title: 'EXP-1' });
  claimNextQueuedTask(dbPath);
  finalizeTaskDelivery(dbPath, runningTask.task_id, { status: 'sent', error: null });
  await sendTask(dbPath, { prompt: 'Queued follow-up', title: 'EXP-2' });

  let queuedIdleVer = null;
  let installedVer = null;
  const mockUpdateState = () => ({
    status: installedVer ? 'up_to_date' : 'available',
    channel: 'beta',
    current_version: installedVer || '0.5.0-beta.1',
    latest_version: '0.5.0-beta.2',
    prerelease: true,
    can_install: !installedVer,
    same_major: true,
    release_url: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.5.0-beta.2',
    notes: '### 简体中文\n- **单次预约更新** (`queue-idle`): 无需二次点击，查看 [Release](https://github.com/MOLUOGH/agy-codex-bridge/releases)',
    queued_for_idle_version: queuedIdleVer,
    message: installedVer ? '已更新至 v0.5.0-beta.2' : '发现新版本 v0.5.0-beta.2'
  });

  const ui = await startBridgeWebUi({
    dbPath,
    port: 0,
    token: UI_TOKEN,
    version: '0.5.0-beta.1',
    env: { AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1' },
    updateManager: {
      getCachedStatus: () => mockUpdateState(),
      checkNow: async () => mockUpdateState(),
      installUpdate: async ({ expectedVersion, requireIdle }) => {
        const qc = getStatus(dbPath).queue_counts;
        if (requireIdle && (qc.sending + qc.sent + qc.queued) > 0) {
          const err = new Error('busy');
          err.code = 'UPDATE_BUSY';
          throw err;
        }
        installedVer = expectedVersion;
        queuedIdleVer = null;
        return { installed: true, version: expectedVersion };
      },
      queueInstallWhenIdle: async ({ expectedVersion }) => {
        queuedIdleVer = expectedVersion || '0.5.0-beta.2';
        return { installed: false, queued: true, queued_for_idle_version: queuedIdleVer };
      },
      cancelQueuedInstall: () => {
        queuedIdleVer = null;
        return { queued: false, queued_for_idle_version: null };
      }
    }
  });

  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const sidebarHtml = await (await fetch(`${base}/sidebar`)).text();
    assert.match(sidebarHtml, /\.ptmod-codex-bridge-toast\s*\{\s*position:\s*fixed;/);

    const dom = buildMiniDomHarness({
      html: sidebarHtml,
      base,
      token: UI_TOKEN
    });
    await dom.flush();

    // 1. Top update banner appears automatically on Console tab when update is cached/auto-detected!
    assert.equal(dom.elementsById.get('update-available-banner').hidden, false);
    assert.match(dom.elementsById.get('update-banner-text').textContent, /0\.5\.0-beta\.2/);
    assert.equal(dom.elementsById.get('settings-update-dot').hidden, false);

    // Clicking '查看并更新' on top banner switches to Settings tab and hides the Console banner
    await dom.elementsById.get('update-banner-action-btn').click();
    await dom.flush();
    assert.equal(dom.elementsById.get('settings-view').hidden, false);
    assert.equal(dom.elementsById.get('update-available-banner').hidden, true);

    // 2. Release notes render via safe DOM Markdown (headings, bold, inline code, verified GitHub link — zero innerHTML)
    const notesEl = dom.elementsById.get('update-notes-text');
    assert.ok(notesEl.children.length >= 2, 'Expected structured DOM children in update-notes-text');
    assert.equal(notesEl.children[0].className, 'ptmod-codex-bridge-md-h');
    const liBody = notesEl.children[1].children[1];
    assert.ok(liBody.children.some(c => c.tagName === 'STRONG' && c.textContent === '单次预约更新'));
    assert.ok(liBody.children.some(c => c.tagName === 'CODE' && c.textContent === 'queue-idle'));
    assert.ok(liBody.children.some(c => c.tagName === 'A' && c.href.startsWith('https://github.com/')));

    // 3. Clicking '立即更新' while 1 running + 1 queued surfaces enriched counts in fixed toast AND inline alert + one-shot queue button!
    await dom.elementsById.get('install-update-btn').click();
    await dom.flush();
    assert.equal(dom.elementsById.get('feedback-toast').hidden, false);
    assert.equal(dom.elementsById.get('feedback-toast').getAttribute('data-tone'), 'error');
    assert.match(dom.elementsById.get('feedback-toast').textContent, /1 个执行中.*1 个排队中/);
    assert.equal(dom.elementsById.get('update-inline-alert').hidden, false);
    assert.match(dom.elementsById.get('update-inline-alert-text').textContent, /1 个执行中.*1 个排队中/);
    assert.equal(dom.elementsById.get('queue-idle-update-btn').hidden, false);

    // 4. Clicking '⏱ 任务完成后自动更新本次版本' schedules one-shot idle update WITHOUT modifying global auto_install_updates!
    await dom.elementsById.get('queue-idle-update-btn').click();
    await dom.flush();
    assert.equal(queuedIdleVer, '0.5.0-beta.2');
    assert.equal(getBridgeSettings(dbPath).auto_install_updates, false, 'Must NOT permanently alter global auto_install_updates');
    assert.match(dom.elementsById.get('update-inline-alert-text').textContent, /已预约单次更新.*0\.5\.0-beta\.2/);
    assert.equal(dom.elementsById.get('cancel-queued-update-btn').hidden, false);

    // 5. Clicking '取消预约' cancels cleanly
    await dom.elementsById.get('cancel-queued-update-btn').click();
    await dom.flush();
    assert.equal(queuedIdleVer, null);
    assert.equal(dom.elementsById.get('update-inline-alert').hidden, true);
  } finally {
    await ui.close();
  }
}));
