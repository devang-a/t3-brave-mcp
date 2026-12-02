import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const WORKER_PATH = resolve('extension/worker.js');
const workerSource = await readFile(WORKER_PATH, 'utf8');
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

function createWorkerHarness({ tabs = new Map(), token = 'a'.repeat(64) } = {}) {
  const localStore = { token, port: 9334, allowlist: ['example.com'] };
  const sessionStore = {};
  const sent = [];
  const attachCalls = [];
  const detachCalls = [];
  const updateCalls = [];
  const listeners = {
    onDetach: [],
    onEvent: [],
    onRemoved: [],
    onMessage: [],
    onAlarm: [],
  };

  let sendCommandImpl = async (target, method) => {
    if (method === 'Target.getTargetInfo') {
      const tab = tabs.get(target.tabId);
      return { targetInfo: { targetId: tab?.cdpTargetId ?? `cdp-${target.tabId}`, type: 'page', title: tab?.title ?? 'T', url: tab?.url ?? '' } };
    }
    return {};
  };
  let attachImpl = async (target) => {
    attachCalls.push(target.tabId);
  };

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this._listeners = new Map();
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.OPEN;
        this._emit('open', {});
      });
    }
    addEventListener(type, fn, opts) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push({ fn, once: Boolean(opts?.once) });
    }
    _emit(type, ev) {
      const list = this._listeners.get(type) ?? [];
      this._listeners.set(type, list.filter(item => !item.once));
      for (const item of list) item.fn(ev);
    }
    send(raw) { sent.push(JSON.parse(raw)); }
    close() { this.readyState = FakeWebSocket.CLOSED; this._emit('close', {}); }
  }

  const chrome = {
    runtime: {
      id: 'ext-test-id',
      lastError: null,
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      getPlatformInfo: cb => cb?.({ os: 'mac' }),
    },
    alarms: {
      get: async () => null,
      create: () => {},
      clear: async () => {},
      onAlarm: { addListener: fn => listeners.onAlarm.push(fn) },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    storage: {
      local: {
        get: async keys => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) if (k in localStore) out[k] = localStore[k];
          return out;
        },
        set: async obj => Object.assign(localStore, obj),
      },
      session: {
        get: async key => ({ [key]: sessionStore[key] }),
        set: async obj => Object.assign(sessionStore, obj),
      },
    },
    tabs: {
      get: async id => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      query: async () => [...tabs.values()].map(t => ({ ...t })),
      update: async (id, props) => {
        updateCalls.push({ id, props });
        const t = tabs.get(id);
        if (t) Object.assign(t, props);
        return t ? { ...t } : null;
      },
      create: async ({ url, active }) => {
        const id = Math.max(100, ...tabs.keys()) + 1;
        const t = { id, url, title: '', active };
        tabs.set(id, t);
        return { ...t };
      },
      remove: async id => { tabs.delete(id); },
      onRemoved: { addListener: fn => listeners.onRemoved.push(fn) },
    },
    debugger: {
      attach: (target, version) => attachImpl(target, version),
      detach: async target => { detachCalls.push(target.tabId); },
      sendCommand: (target, method, params) => sendCommandImpl(target, method, params),
      onEvent: { addListener: fn => listeners.onEvent.push(fn) },
      onDetach: { addListener: fn => listeners.onDetach.push(fn) },
    },
    commands: { onCommand: { addListener: () => {} } },
  };

  const timers = new Set();
  const context = vm.createContext({
    chrome,
    WebSocket: FakeWebSocket,
    TextEncoder,
    URL,
    navigator: { userAgent: 'Brave-Test' },
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout: id => { timers.delete(id); clearTimeout(id); },
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      timers.add(id);
      return id;
    },
    clearInterval: id => { timers.delete(id); clearInterval(id); },
    console,
  });

  vm.runInContext(workerSource, context, { filename: 'extension/worker.js' });

  const sendMessage = msg => new Promise(resolve => {
    listeners.onMessage[0](msg, { id: 'ext-test-id' }, resolve);
  });
  const fireDetach = (tabId, reason) => Promise.all(listeners.onDetach.map(fn => fn({ tabId }, reason)));
  const fireTabRemoved = tabId => { tabs.delete(tabId); for (const fn of listeners.onRemoved) fn(tabId); };
  const cleanup = () => { for (const id of timers) { clearTimeout(id); clearInterval(id); } timers.clear(); };

  return {
    tabs, sent, attachCalls, detachCalls, updateCalls,
    sendMessage, fireDetach, fireTabRemoved, cleanup,
    setSendCommand: fn => { sendCommandImpl = fn; },
    setAttach: fn => { attachImpl = fn; },
  };
}

test('worker auto-reattaches on target_closed for live https tab, keeps stable targetId, and emits targetReset(reattached:true)', async t => {
  const tabs = new Map([[1, { id: 1, url: 'https://app.example.com/step1', title: 'Step 1', active: true, cdpTargetId: 'orig-target' }]]);
  const h = createWorkerHarness({ tabs });
  t.after(h.cleanup);
  await tick();

  const shared = await h.sendMessage({ action: 'share' });
  assert.equal(shared.ok, true);
  assert.equal(shared.tabs[0].targetId, 'orig-target');
  assert.ok(h.updateCalls.some(u => u.id === 1 && u.props.autoDiscardable === false));

  // Simulate COOP / cross-origin swap changing Chrome's internal cdpTargetId while tab 1 stays open.
  tabs.get(1).url = 'https://login.microsoftonline.com/auth';
  tabs.get(1).cdpTargetId = 'swapped-cdp-target';
  await h.fireDetach(1, 'target_closed');

  const st = await h.sendMessage({ action: 'status' });
  assert.equal(st.count, 1);
  assert.equal(st.tabs[0].targetId, 'orig-target'); // Logical targetId preserved!
  assert.equal(st.tabs[0].url, 'https://login.microsoftonline.com/auth');
  assert.ok(h.sent.some(m => m.method === 'bridge.targetReset' && m.params?.targetId === 'orig-target' && m.params?.reattached === true));
});

test('worker aborts attemptReattach immediately and never reattaches when user clicks Cancel (canceled_by_user)', async t => {
  const tabs = new Map([[1, { id: 1, url: 'https://example.com/', title: 'Ex', active: true, cdpTargetId: 't1' }]]);
  const h = createWorkerHarness({ tabs });
  t.after(h.cleanup);
  await tick();

  await h.sendMessage({ action: 'share' });
  assert.equal(h.attachCalls.length, 1);

  // During reattach iteration 1, simulate user clicking Cancel while Target.getTargetInfo is in flight.
  let getInfoCalls = 0;
  h.setSendCommand(async (target, method) => {
    if (method === 'Target.getTargetInfo') {
      getInfoCalls += 1;
      await h.fireDetach(target.tabId, 'canceled_by_user');
      throw new Error('Debugger is not attached');
    }
    return {};
  });

  await h.fireDetach(1, 'target_closed');
  await tick(400);

  // Must NOT have attempted a 3rd attach after canceled_by_user!
  assert.equal(h.attachCalls.length, 2);
  assert.equal(getInfoCalls, 1);
  const st = await h.sendMessage({ action: 'status' });
  assert.equal(st.count, 0);
  assert.equal(st.lastDetach?.reason, 'canceled_by_user');
});

test('worker refuses to reattach to restricted URLs and empty URLs', async t => {
  for (const badUrl of ['chrome://settings', 'brave://extensions', 'about:settings', 'chrome-untrusted://media', 'file:///etc/passwd']) {
    const tabs = new Map([[1, { id: 1, url: 'https://example.com/', title: 'Ex', active: true, cdpTargetId: 't1' }]]);
    const h = createWorkerHarness({ tabs });
    t.after(h.cleanup);
    await tick();

    await h.sendMessage({ action: 'share' });
    tabs.get(1).url = badUrl;
    await h.fireDetach(1, 'target_closed');

    assert.equal(h.attachCalls.length, 1, `should not reattach to ${badUrl}`);
    const st = await h.sendMessage({ action: 'status' });
    assert.equal(st.count, 0);
  }

  // Also test post-attach targetInfo.url landing on a restricted URL -> detaches and refuses.
  const tabs = new Map([[1, { id: 1, url: 'https://example.com/', title: 'Ex', active: true, cdpTargetId: 't1' }]]);
  const h = createWorkerHarness({ tabs });
  t.after(h.cleanup);
  await tick();
  await h.sendMessage({ action: 'share' });
  h.setSendCommand(async () => ({ targetInfo: { targetId: 't2', type: 'page', title: 'Settings', url: 'chrome://settings' } }));
  await h.fireDetach(1, 'target_closed');
  const st = await h.sendMessage({ action: 'status' });
  assert.equal(st.count, 0);
  assert.ok(h.detachCalls.includes(1));
});

test('worker wakes attemptReattach immediately on tabs.onRemoved and disconnectAll cleans up reattaching tabs', async t => {
  const tabs = new Map([[1, { id: 1, url: 'https://example.com/', title: 'Ex', active: true, cdpTargetId: 't1' }]]);
  const h = createWorkerHarness({ tabs });
  t.after(h.cleanup);
  await tick();
  await h.sendMessage({ action: 'share' });

  // Fire target_closed then immediately remove the tab: reattach promise must finish quickly (<100ms).
  const start = Date.now();
  const detachPromise = h.fireDetach(1, 'target_closed');
  await tick(20);
  h.fireTabRemoved(1);
  await detachPromise;
  assert.ok(Date.now() - start < 100, 'should abort sleep immediately on tab removal');
  assert.ok(h.sent.some(m => m.method === 'bridge.detach' && m.params?.targetId === 't1'));

  // Test disconnectAll while a tab is in reattaching state restores autoDiscardable and detaches.
  tabs.set(2, { id: 2, url: '', pendingUrl: '', title: 'Loading', active: true, cdpTargetId: 't2' });
  tabs.get(2).url = 'https://example.com/';
  await h.sendMessage({ action: 'share' });
  tabs.get(2).url = ''; // keep in reattaching sleep
  const reattachP = h.fireDetach(2, 'target_closed');
  await tick(30);
  h.updateCalls.length = 0;
  h.detachCalls.length = 0;
  await h.sendMessage({ action: 'disconnect' });
  await reattachP;
  assert.ok(h.detachCalls.includes(2), 'disconnectAll must detach reattaching tab');
  assert.ok(h.updateCalls.some(u => u.id === 2 && u.props.autoDiscardable === true), 'disconnectAll must restore autoDiscardable');
});

test('rapid unshare -> re-share -> target_closed still auto-reattaches without stale intentionalDetach timer clobbering', async t => {
  const tabs = new Map([[1, { id: 1, url: 'https://example.com/', title: 'Ex', active: true, cdpTargetId: 't1' }]]);
  const h = createWorkerHarness({ tabs });
  t.after(h.cleanup);
  await tick();

  await h.sendMessage({ action: 'share' });
  await h.sendMessage({ action: 'unshare', tabId: 1 });
  // Immediately re-share within the 1000ms intentionalDetach window.
  await h.sendMessage({ action: 'share' });
  // Now simulate a COOP target_closed right away: must auto-reattach, NOT be treated as intentionalDetach!
  await h.fireDetach(1, 'target_closed');
  const st = await h.sendMessage({ action: 'status' });
  assert.equal(st.count, 1);
  assert.equal(st.tabs[0].targetId, 't1');
});
