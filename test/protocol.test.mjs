import { mcpRequest as message } from './fixtures/tool-call.mjs';
import { test } from 'node:test';
import packageInfo from '../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readLfLines } from '../src/core/lf-lines.mjs';
import {
  dispatchMcp,
  MODERN_VERSION,
  META,
  MCP_INPUT_LIMIT,
  toolDefinitions,
  callBridgeTool,
} from '../src/mcp/protocol.mjs';
import { StdioTransport } from '../src/mcp/protocol-stdio.mjs';
import { publicSchemas } from '../src/mcp/tool-schemas.mjs';
import { CONTENT_KINDS } from '../src/read/read-schema.mjs';
import { MAX_IMAGES } from '../src/ops/prompt-input.mjs';

// Every tool call captures its receive-time policy before execution.
const captureRequestContext = async () => ({});
const stub = { captureRequestContext, list_sessions: async (args) => ({ sessions: [], args }) };

test('oversized input collections reject before inspecting elements or admitting work', async () => {
  const bridge = { captureRequestContext: () => assert.fail('Invalid request reached admission') };
  for (const [name, field, limit, identity] of [
    ['batch', 'operations', 10, {}],
    ['read', 'refs', 8, { session_id: 'fixture' }],
    ['send', 'images', MAX_IMAGES, { session_id: 'fixture' }],
    ['create_session', 'images', MAX_IMAGES, { project: '/fixture' }],
  ]) {
    const values = new Array(limit + 1);
    Object.defineProperty(values, 0, {
      get: () => assert.fail(`${name} inspected an element of an oversized collection`),
    });
    const { structuredContent } = await callBridgeTool(bridge, name, {
      ...identity,
      [field]: values,
    });
    assert.equal(structuredContent.error.code, 'INVALID_ARGUMENTS');
    assert.deepEqual(
      structuredContent.error.issues.map(({ path }) => path),
      [[field]],
    );
  }
});

test('public text limits retain UTF-16 units and trim search before validation', () => {
  for (const [name, field, limit, identity] of [
    ['read', 'query', 2048, { session_id: 'fixture' }],
    ['send', 'text', 100000, { session_id: 'fixture' }],
    ['maintain_session', 'instructions', 100000, { session_id: 'fixture', action: 'compact' }],
  ]) {
    const text = '😀'.repeat(limit / 2);
    assert.equal(publicSchemas[name].safeParse({ ...identity, [field]: text }).success, true);
    assert.equal(
      publicSchemas[name].safeParse({ ...identity, [field]: text + 'a' }).success,
      false,
    );
  }
  assert.equal(
    publicSchemas.read.parse({ session_id: 'fixture', query: ' '.repeat(2048) + 'needle ' }).query,
    'needle',
  );
});

test('modern requests are self-contained; discovery and tool list carry required fields', async () => {
  const discovery = await dispatchMcp(stub, message('server/discover'));
  assert.equal(discovery.status, 200);
  assert.equal(discovery.message.result.resultType, 'complete');
  assert.deepEqual(discovery.message.result.supportedVersions, [MODERN_VERSION]);
  assert.equal(discovery.message.result.ttlMs, 0);
  assert.equal(discovery.message.result.cacheScope, 'private');
  const listed = (await dispatchMcp(stub, message('tools/list'))).message.result;
  assert.deepEqual(discovery.message.result._meta[META + 'serverInfo'], {
    name: 'pi-session-bridge',
    version: packageInfo.version,
  });
  assert.equal(listed.ttlMs, 0);
  assert.equal(listed.cacheScope, 'private');
  const serializedTools = JSON.stringify(listed.tools);
  assert.ok(Buffer.byteLength(serializedTools) < 16384, 'tools/list should stay compact');
  assert.ok(!/codemode|magic context/i.test(serializedTools), 'core tool schemas stay plugin-free');
  const read = listed.tools.find((tool) => tool.name === 'read').inputSchema;
  assert.equal(
    read.properties.range.default,
    undefined,
    'Cursor-only continuation must not acquire a new range',
  );
  assert.equal(read.properties.range.properties.recent.minimum, -1);
  assert.equal(read.properties.content.properties.input.type, 'boolean');
  assert.equal(read.properties.content.properties.assistant.minimum, -1);
  assert.ok(!(read.required ?? []).includes('range'));
  const direct = await dispatchMcp(
    stub,
    message('tools/call', { name: 'list_sessions', arguments: { project: 'abc' } }),
  );
  assert.deepEqual(direct.message.result.structuredContent.args, { project: 'abc' });
});
test('modern versions, required metadata and unknown methods use official error codes', async () => {
  const wrong = message('tools/list');
  wrong.params._meta[META + 'protocolVersion'] = '2099-01-01';
  const rejected = await dispatchMcp(stub, wrong);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.message.error.code, -32022);
  assert.equal(rejected.message.error.data.requested, '2099-01-01');
  assert.deepEqual(rejected.message.error.data.supported, [MODERN_VERSION]);
  wrong.params._meta[META + 'protocolVersion'] = '\u0000'.repeat(MCP_INPUT_LIMIT / 6 - 100);
  const oversized = await dispatchMcp(stub, wrong);
  assert.equal(oversized.message.error.code, -32022);
  assert.ok(Buffer.byteLength(JSON.stringify(oversized.message)) < 4096);
  for (const key of [META + 'protocolVersion', META + 'clientCapabilities']) {
    const body = message('server/discover');
    delete body.params._meta[key];
    assert.equal((await dispatchMcp(stub, body)).message.error.code, -32602);
  }
  const unknown = await dispatchMcp(stub, message('not/a/method'));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.message.error.code, -32601);
  assert.equal(
    (await dispatchMcp(stub, message('tools/call', { name: 'missing_tool' }))).message.error.code,
    -32602,
  );
});
test('public mutation payloads are validated before dispatch', async () => {
  const defs = toolDefinitions();
  assert.deepEqual(defs.find((t) => t.name === 'send').inputSchema.properties.mode.enum, [
    'steer',
    'follow_up',
    'idle_only',
  ]);
  const calls = [];
  const bridge = {
    captureRequestContext,
    create_session: async (args) => (calls.push(args), { status: 'started' }),
    maintain_session: async (args) => (
      calls.push(args),
      { status: 'skipped', reason: 'no_active_owner' }
    ),
  };
  const call = async (name, args) =>
    (await dispatchMcp(bridge, message('tools/call', { name, arguments: args }))).message.result;
  const project = '/tmp/p';
  for (const args of [{ project }, { project, text: 'initial' }])
    assert.equal((await call('create_session', args)).isError, undefined);
  for (const args of [
    { project, thinking_level: 'high' },
    { project, unexpected: true },
  ])
    assert.equal(
      (await call('create_session', args)).structuredContent.error.code,
      'INVALID_ARGUMENTS',
    );
  const target = { session_id: 'ps_test', action: 'reload' };
  assert.deepEqual((await call('maintain_session', target)).structuredContent, {
    status: 'skipped',
    reason: 'no_active_owner',
  });
  assert.equal(
    (await call('maintain_session', { ...target, interrupt: true })).structuredContent.error.code,
    'INVALID_ARGUMENTS',
  );
  assert.deepEqual(calls, [{ project }, { project, text: 'initial' }, target]);
});
test('bounded stdio handles modern no-handshake calls, cancellation and oversized input', async () => {
  const input = new PassThrough(),
    output = new PassThrough(),
    lines = [];
  readLfLines(output, (line) => lines.push(JSON.parse(line)));
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const bridge = {
    captureRequestContext,
    list_sessions: async (_args, options) => {
      assert.equal(Object.hasOwn(options, 'signal'), false);
      entered.resolve();
      await release.promise;
      return { sessions: [] };
    },
  };
  const transport = new StdioTransport(async (body) => (await dispatchMcp(bridge, body)).message, {
    input,
    output,
  });
  await transport.start();
  input.write(
    JSON.stringify(message('tools/call', { name: 'list_sessions', arguments: {} }, 42)) + '\n',
  );
  await entered.promise;
  input.write(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 42 },
    }) + '\n',
  );
  release.resolve();
  await transport.drain();
  assert.equal(lines.length, 0);
  input.write(Buffer.alloc(MCP_INPUT_LIMIT - 7, 120));
  input.write(Buffer.alloc(8, 120));
  input.write(
    '\n{"jsonrpc":"2.0","id":44,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}\r\n',
  );
  const id = 'Before\u2028between\u2029after 😀 汉字';
  for (const byte of Buffer.from(JSON.stringify(message('ping', {}, id)) + '\r\n'))
    input.write(Buffer.of(byte));
  await transport.drain();
  assert.equal(lines[0].error.message, 'INPUT_TOO_LARGE');
  assert.equal(lines.find((line) => line.id === 44).result.protocolVersion, '2025-11-25');
  assert.ok(lines.find((line) => line.id === id).result);
  await transport.close();
});
