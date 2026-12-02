import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BackendController } from '../backend.mjs';
import { createCompanion } from '../mcp.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 't3-backend-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('backend defaults to preview, pins targetId per-session in memory, and persists only backend to selection.json', async t => {
  const path = await directory(t);
  const controllerA = new BackendController({ directory: path });
  const controllerB = new BackendController({ directory: path });
  assert.deepEqual(await controllerA.selection(), { backend: 'preview' });

  await controllerA.select('brave', 'tab-a');
  await controllerB.select('brave', 'tab-b');

  // Parallel agents keep independent targetId pins without clobbering each other.
  assert.deepEqual(await controllerA.selection(), { backend: 'brave', targetId: 'tab-a' });
  assert.deepEqual(await controllerB.selection(), { backend: 'brave', targetId: 'tab-b' });

  // selection.json stores only backend, never a shared targetId.
  assert.deepEqual(JSON.parse(await readFile(join(path, 'selection.json'), 'utf8')), { backend: 'brave' });

  // Switching backend preserves this session's in-memory targetId.
  await controllerA.select('preview');
  await controllerA.select('brave');
  assert.deepEqual(await controllerA.selection(), { backend: 'brave', targetId: 'tab-a' });
});

test('selection refuses unsupported backend and unsafe bridge endpoints', async t => {
  const path = await directory(t), controller = new BackendController({ directory: path });
  await assert.rejects(controller.select('other'), /brave or preview/);
  await writeFile(join(path, 'config.json'), JSON.stringify({ endpoint: 'https://example.com', token: 'a'.repeat(64) }));
  await assert.rejects(controller.configuration(), /127.0.0.1/);
});

test('MCP stdio lists tools without a bridge and honors preview mode', async t => {
  const path = await directory(t);
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve('mcp.mjs')], env: { ...process.env, T3_BRAVE_STATE_DIR: path }, stderr: 'pipe' });
  let errors = ''; transport.stderr?.on('data', chunk => { errors += chunk; });
  const client = new Client({ name: 'companion-test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.some(t => t.name === 'browser_backend'));
  assert.ok(tools.some(t => t.name === 'browser_open_tab'));
  assert.ok(tools.some(t => t.name === 'browser_close_tab'));
  assert.ok(tools.some(t => t.name === 'browser_snapshot'));
  assert.ok(!tools.some(t => t.name === 'browser_close'));
  const status = await client.callTool({ name: 'browser_backend', arguments: {} });
  assert.equal(JSON.parse(status.content[0].text).backend, 'preview');
  const blocked = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  assert.equal(blocked.isError, true); assert.match(blocked.content[0].text, /preview_\*/);
  const selected = await client.callTool({ name: 'browser_backend', arguments: { backend: 'brave', targetId: 'chosen' } });
  assert.equal(JSON.parse(selected.content[0].text).backend, 'brave');
  const unavailable = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  assert.equal(unavailable.isError, true); assert.match(unavailable.content[0].text, /not configured/);
  assert.equal(errors, '');
});

test('connectionKey waits through brief bridge reconnecting window before failing', async t => {
  const path = await directory(t);
  const controller = new BackendController({ directory: path });
  await controller.select('brave', 'tab-1');
  let polls = 0;
  controller.targets = async () => {
    polls += 1;
    if (polls < 3) return { config: { endpoint: 'http://127.0.0.1:9334', token: 'a'.repeat(64) }, targets: [] };
    return {
      config: { endpoint: 'http://127.0.0.1:9334', token: 'a'.repeat(64) },
      targets: [{ id: 'tab-1', type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:9334/devtools/page/tab-1?token=${'a'.repeat(64)}` }],
    };
  };
  controller.bridgeStatus = async () => ({ connected: false, reconnecting: true, targets: [] });
  const key = await controller.connectionKey({ waitForReconnectMs: 1500 });
  assert.equal(key.targetId, 'tab-1');
  assert.equal(polls, 3);
});

test('isHealthy returns false when page is closed even if browser reports connected', async t => {
  const path = await directory(t);
  const controller = new BackendController({ directory: path });
  let pageClosed = false;
  controller.key = 'k1';
  controller.browser = {
    isConnected: () => true,
    contexts: () => [{ pages: () => [{ isClosed: () => pageClosed }] }],
    close: async () => {},
  };
  assert.equal(controller.isHealthy('k1'), true);
  assert.equal(controller.isHealthy('other'), false);
  pageClosed = true;
  assert.equal(controller.isHealthy('k1'), false);
});

test('MCP companion resets stale inner session and retries read-only tools once, but never auto-retries mutating tools', async t => {
  const path = await directory(t);
  const controller = new BackendController({ directory: path });
  await controller.select('brave', 'tab-1');
  controller.connectionKey = async () => ({ key: 'k1', endpoint: 'ws://127.0.0.1:9334/devtools/page/tab-1', token: 'a'.repeat(64), targetId: 'tab-1' });
  let healthy = true;
  controller.isHealthy = () => healthy;

  let innerCreates = 0;
  let innerCloses = 0;
  let snapshotCalls = 0;
  let clickCalls = 0;

  const companion = await createCompanion({
    controller,
    createInner: async key => {
      if (key !== undefined) innerCreates += 1;
      return {
        key,
        server: { close: async () => { if (key !== undefined) innerCloses += 1; } },
        client: {
          close: async () => {},
          listTools: async () => ({ tools: [{ name: 'browser_snapshot', inputSchema: { type: 'object' } }, { name: 'browser_click', inputSchema: { type: 'object' } }] }),
          callTool: async ({ name }) => {
            if (name === 'browser_snapshot') {
              snapshotCalls += 1;
              if (snapshotCalls === 1) {
                return { isError: true, content: [{ type: 'text', text: 'Error: Target page, context or browser has been closed' }] };
              }
              return { content: [{ type: 'text', text: 'Recovered snapshot OK' }] };
            }
            if (name === 'browser_click') {
              clickCalls += 1;
              throw new Error('MCP error -32001: Request timed out');
            }
            throw new Error(`unexpected tool ${name}`);
          },
        },
      };
    },
  });
  t.after(() => companion.close());

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await companion.server.connect(serverTransport);
  const client = new Client({ name: 'self-heal-test', version: '1' });
  await client.connect(clientTransport);
  t.after(() => client.close());

  // Read-only tool: fails once with Target closed -> closes stale inner -> recreates inner -> succeeds on retry.
  const snap = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  assert.notEqual(snap.isError, true);
  assert.match(snap.content[0].text, /Recovered snapshot OK/);
  assert.equal(snapshotCalls, 2);
  assert.equal(innerCreates, 2);
  assert.equal(innerCloses, 1);

  // Mutating tool: hits timeout -> closes stale inner, NEVER auto-retries, surfaces recovery note.
  const click = await client.callTool({ name: 'browser_click', arguments: {} });
  assert.equal(click.isError, true);
  assert.equal(clickCalls, 1);
  assert.equal(innerCloses, 2);
  assert.match(click.content[0].text, /still attached/i);
});

test('MCP companion caps read-only retry at 1 and treats browser_tabs select as mutating', async t => {
  const path = await directory(t);
  const controller = new BackendController({ directory: path });
  await controller.select('brave', 'tab-1');
  controller.connectionKey = async () => ({ key: 'k1', endpoint: 'ws://127.0.0.1:9334/devtools/page/tab-1', token: 'a'.repeat(64), targetId: 'tab-1' });
  controller.isHealthy = () => true;

  let snapshotCalls = 0;
  let tabsSelectCalls = 0;
  let tabsListCalls = 0;

  const companion = await createCompanion({
    controller,
    createInner: async key => ({
      key,
      server: { close: async () => {} },
      client: {
        close: async () => {},
        listTools: async () => ({
          tools: [
            { name: 'browser_snapshot', inputSchema: { type: 'object' } },
            { name: 'browser_tabs', inputSchema: { type: 'object' } },
          ],
        }),
        callTool: async ({ name, arguments: args }) => {
          if (name === 'browser_snapshot') {
            snapshotCalls += 1;
            return { isError: true, content: [{ type: 'text', text: 'Error: Session closed' }] };
          }
          if (name === 'browser_tabs' && args?.action === 'select') {
            tabsSelectCalls += 1;
            return { isError: true, content: [{ type: 'text', text: 'Error: Session closed' }] };
          }
          if (name === 'browser_tabs' && args?.action === 'list') {
            tabsListCalls += 1;
            if (tabsListCalls === 1) return { isError: true, content: [{ type: 'text', text: 'Error: Debugger is not attached' }] };
            return { content: [{ type: 'text', text: 'Tab list OK' }] };
          }
          throw new Error(`unexpected ${name}`);
        },
      },
    }),
  });
  t.after(() => companion.close());

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await companion.server.connect(serverTransport);
  const client = new Client({ name: 'retry-cap-test', version: '1' });
  await client.connect(clientTransport);
  t.after(() => client.close());

  const doubleFail = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  assert.equal(doubleFail.isError, true);
  assert.equal(snapshotCalls, 2); // Initial + at most 1 retry!

  const sel = await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: 0 } });
  assert.equal(sel.isError, true);
  assert.equal(tabsSelectCalls, 1); // Mutating action MUST NOT auto-retry!

  const list = await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
  assert.notEqual(list.isError, true);
  assert.equal(tabsListCalls, 2); // Read-only list retries once and recovers!
});

test('BackendController.context deduplicates concurrent connects and closes superseded connect on disconnect', async t => {
  const path = await directory(t);
  let connectCount = 0;
  let releaseConnect;
  let closedBrowsers = 0;
  const controller = new BackendController({
    directory: path,
    connect: () => {
      connectCount += 1;
      return new Promise(resolve => {
        releaseConnect = () => resolve({
          isConnected: () => true,
          contexts: () => [{ pages: () => [{ isClosed: () => false }] }],
          close: async () => { closedBrowsers += 1; },
        });
      });
    },
  });
  await controller.select('brave', 'tab-1');
  controller.connectionKey = async () => ({ key: 'k1', endpoint: 'ws://127.0.0.1:9334/devtools/page/tab-1', token: 'a'.repeat(64), targetId: 'tab-1' });

  // Two concurrent context() calls share one connect() call.
  const p1 = controller.context('k1');
  const p2 = controller.context('k1');
  await new Promise(r => setTimeout(r, 15));
  assert.equal(connectCount, 1);
  releaseConnect();
  const [c1, c2] = await Promise.all([p1, p2]);
  assert.equal(c1, c2);

  // Disconnect resets; now start a new connect() and supersede it with disconnect() mid-flight.
  await controller.disconnect();
  const p3 = controller.context('k1');
  await new Promise(r => setTimeout(r, 15));
  assert.equal(connectCount, 2);
  await controller.disconnect();
  releaseConnect();
  await assert.rejects(p3, /Browser selection changed/);
  assert.equal(controller.browser, undefined);
  assert.equal(closedBrowsers, 2); // 1 from first disconnect + 1 from superseded connect!
});
