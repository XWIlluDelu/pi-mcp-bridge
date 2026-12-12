import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createMagicContextReader } from './index.mjs';

// Storage fields are based on MC 0.49.20; migration numbers are not a read contract.
// Only the tables and columns it queries are needed in these isolated fixtures.
const schema = `
  CREATE TABLE session_projects(session_id TEXT, harness TEXT, project_path TEXT, PRIMARY KEY(session_id,harness));
  CREATE TABLE session_meta(session_id TEXT PRIMARY KEY, harness TEXT, counter INTEGER, cached_m0_bytes BLOB);
  CREATE TABLE compartments(
    id INTEGER PRIMARY KEY, session_id TEXT, harness TEXT, sequence INTEGER,
    title TEXT, content TEXT, p1 TEXT, p2 TEXT, p3 TEXT, p4 TEXT,
    start_message_id TEXT, end_message_id TEXT, start_block_index INTEGER, end_block_index INTEGER,
    rebase_status TEXT DEFAULT 'ok', created_at INTEGER
  );
  CREATE TABLE memories(
    id INTEGER PRIMARY KEY, project_path TEXT, category TEXT, content TEXT, importance INTEGER,
    status TEXT, expires_at INTEGER, source_session_id TEXT, source_type TEXT,
    verification_status TEXT, updated_at INTEGER, superseded_by_memory_id INTEGER
  );
`;

async function fixture(t, relations = {}) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'bridge-mc-'));
  const cwd = path.join(directory, 'project');
  await fs.mkdir(cwd);
  const database = path.join(directory, 'context.db');
  const db = new DatabaseSync(database);
  db.exec(schema);
  const identity = `dir:${createHash('md5').update(cwd).digest('hex').slice(0, 12)}`;
  const context = {
    session: { id: 'ps_public', native_id: 'native-public', cwd },
    owner: { available: false, commands: [], tools: [] },
    request: {},
    selection: { content: { summary: -1, memory: -1 } },
    nativeRead: async ({ entry_ids }) => ({
      entry_relations: Object.fromEntries(entry_ids.map((id) => [id, relations[id] ?? 'unknown'])),
    }),
  };
  db.prepare('INSERT INTO session_projects VALUES(?,?,?)').run('native-public', 'pi', identity);
  t.after(async () => {
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const insert = (table, row) =>
    db
      .prepare(
        `INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row)
          .map(() => '?')
          .join(',')})`,
      )
      .run(...Object.values(row));
  const compartment = (overrides = {}) =>
    insert('compartments', {
      id: 1,
      session_id: 'native-public',
      harness: 'pi',
      sequence: 1,
      title: 'Design decision',
      content: 'Stored summary',
      p1: 'Detailed summary',
      p2: 'Brief with anchors',
      p3: 'Decision',
      p4: null,
      start_message_id: 'entry-start',
      end_message_id: 'entry-end',
      end_block_index: 2,
      rebase_status: 'ok',
      created_at: 1000,
      ...overrides,
    });
  const memory = (overrides = {}) =>
    insert('memories', {
      id: 1,
      project_path: identity,
      category: 'CONSTRAINTS',
      content: 'Public constraint',
      importance: 90,
      status: 'active',
      expires_at: null,
      source_session_id: 'origin-public',
      source_type: 'historian',
      verification_status: 'verified',
      updated_at: 1000,
      superseded_by_memory_id: null,
      ...overrides,
    });
  return { directory, database, db, cwd, context, compartment, memory };
}

test('the reader requires an existing database and a compatible schema', async (t) => {
  const f = await fixture(t);
  assert.throws(
    () => createMagicContextReader({ database: 'relative.db' }),
    /MAGIC_CONTEXT_INVALID_OPTIONS/,
  );
  const missing = path.join(f.directory, 'missing.db');
  assert.throws(
    () => createMagicContextReader({ database: missing }),
    /MAGIC_CONTEXT_DATABASE_UNAVAILABLE/,
  );
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
  f.db.exec('ALTER TABLE compartments DROP COLUMN rebase_status');
  assert.throws(
    () => createMagicContextReader({ database: f.database }),
    /MAGIC_CONTEXT_SCHEMA_MISMATCH/,
  );
});

test('global project registration and foreign harness records do not activate a reader', async (t) => {
  const f = await fixture(t),
    reader = createMagicContextReader({ database: f.database });
  f.memory();
  assert.equal(
    await reader.matches(f.context),
    false,
    'session_projects may be background backfilled',
  );
  assert.equal(
    await reader.matches({
      ...f.context,
      session: { ...f.context.session, cwd: path.join(f.directory, 'removed-cwd') },
    }),
    false,
    'an unrelated backfilled session does not need its old cwd to exist',
  );
  f.compartment({ harness: 'opencode' });
  assert.equal(await reader.matches(f.context), false);
  assert.equal(
    await reader.matches({ ...f.context, session: { ...f.context.session, native_id: 'other' } }),
    false,
  );
  f.db.prepare('INSERT INTO session_meta VALUES(?,?,?,?)').run('native-public', 'pi', 0, null);
  assert.equal(await reader.matches(f.context), false);
  f.db.exec('UPDATE session_meta SET counter=1');
  f.db.prepare('UPDATE session_projects SET project_path=?').run('dir:another-project');
  assert.equal(await reader.matches(f.context), false);
  await assert.rejects(reader.read(f.context), /MAGIC_CONTEXT_SESSION_MISMATCH/);
});

test('live registration is target-specific and still requires the matching project identity', async (t) => {
  const f = await fixture(t),
    reader = createMagicContextReader({ database: f.database });
  const owner = { available: true, commands: ['ctx-status', 'ctx-recomp'], tools: [] };
  assert.equal(await reader.matches({ ...f.context, owner }), true);
  assert.equal(
    await reader.matches({ ...f.context, owner: { ...owner, available: false } }),
    false,
  );
  assert.equal(
    await reader.matches({ ...f.context, owner: { ...owner, commands: ['ctx-status'] } }),
    false,
  );
  execFileSync('git', ['-C', f.cwd, 'init', '--quiet']);
  assert.equal(await reader.matches({ ...f.context, owner }), true, 'unborn repository');
  await fs.rename(path.join(f.cwd, '.git'), path.join(f.directory, 'original-git'));
  await fs.writeFile(path.join(f.cwd, '.git'), 'gitdir: missing-worktree-metadata\n');
  await assert.rejects(reader.matches({ ...f.context, owner }), /PROJECT_IDENTITY_UNAVAILABLE/);
  await fs.unlink(path.join(f.cwd, '.git'));
  f.db.exec("UPDATE session_projects SET project_path='git:wrong'");
  assert.equal(await reader.matches({ ...f.context, owner }), false);
});

test('stored summaries use existing MC tiers and source relationships without database writes', async (t) => {
  const f = await fixture(t);
  f.compartment();
  f.compartment({ id: 2, sequence: 2, p2: '', p3: 'Second decision', rebase_status: 'unresolved' });
  f.compartment({
    id: 3,
    sequence: 3,
    p1: null,
    p2: null,
    p3: null,
    content: 'Existing flat summary',
    end_message_id: 'synth-user-abc',
  });
  f.compartment({
    id: 4,
    sequence: 4,
    title: '',
    content: '',
    p1: null,
    p2: '',
    p3: '',
    p4: 'Search anchor',
  });
  f.compartment({ id: 5, sequence: 5, session_id: 'other-session', content: 'EXCLUDED_SESSION' });
  f.memory();
  f.memory({ id: 2, importance: 50, status: 'permanent', content: 'Permanent convention' });
  f.memory({ id: 3, status: 'archived', content: 'EXCLUDED_ARCHIVED' });
  f.memory({ id: 4, expires_at: 1, content: 'EXCLUDED_EXPIRED' });
  f.memory({ id: 5, superseded_by_memory_id: 1, content: 'EXCLUDED_SUPERSEDED' });
  f.memory({ id: 6, project_path: 'other-project', content: 'EXCLUDED_PROJECT' });
  const before = await fs.readFile(f.database);
  const reader = createMagicContextReader({ database: f.database });
  assert.equal(await reader.matches(f.context), true);
  const result = await reader.read(f.context);
  assert.equal(result.native, true);
  assert.deepEqual(
    result.items.map((item) => item.id),
    ['compartment:1', 'compartment:2', 'compartment:3', 'compartment:4', 'memory:2', 'memory:1'],
  );
  assert.equal(result.items[0].text, 'Detailed summary');
  assert.equal(result.items[0].preview, 'Brief with anchors');
  assert.equal(result.items[0].source.mc_end_block_index, 2);
  assert.equal(result.items[0].source.end_block_index, undefined);
  assert.equal(result.items[1].preview, 'Second decision');
  assert.equal(result.items[1].source.source_unavailable, 'unresolved_boundary');
  assert.equal(result.items[1].source.source_entry_id, undefined);
  assert.equal(result.items[2].text, 'Existing flat summary');
  assert.equal(result.items[2].source.source_unavailable, 'no_native_history_leaf');
  assert.equal(result.items[3].text, 'Search anchor');
  assert.equal(result.items[3].preview, 'Search anchor');
  assert.equal(result.items[4].source.scope, 'own_project');
  assert.equal(result.items[4].source.origin_session_id, 'origin-public');
  assert.equal(result.items[4].source.source_entry_id, undefined);
  assert.deepEqual(result.coverage, [
    { type: 'summary', selected: 4, total: 4 },
    { type: 'memory', selected: 2, total: 2 },
  ]);
  assert.deepEqual(await fs.readFile(f.database), before);
  assert.equal(
    await reader.matches({ ...f.context, request: { leaf_id: null } }),
    false,
    'explicit leaf_id should fall back to native Session Context',
  );
});

test('filter by branch before limiting and link only verified native history', async (t) => {
  const relations = {
    root: 'on_branch',
    current: 'on_branch',
    missing: 'unknown',
    old: 'off_branch',
  };
  const f = await fixture(t, relations);
  const reader = createMagicContextReader({ database: f.database });
  for (const [i, end] of Object.keys(relations).entries())
    f.compartment({ id: i + 1, sequence: i, end_message_id: end });
  const recent = await reader.read({
    ...f.context,
    selection: { content: { summary: 2, memory: 0 } },
  });
  assert.deepEqual(recent.coverage[0], { type: 'summary', selected: 2, total: 4, excluded: 1 });
  assert.deepEqual(
    recent.items.map((item) => item.source.mc_end_message_id),
    ['current', 'missing'],
  );
  assert.equal(recent.items[1].source.source_entry_id, undefined);
  const full = await reader.read(f.context);
  const old = full.items.find((item) => item.branch_relation === 'off_branch');
  assert.equal(old.source.source_entry_id, 'old');
  assert.equal(old.source.source_relation, 'history_leaf');
});

test('limited memory reads see committed priorities and count all eligible rows', async (t) => {
  const f = await fixture(t);
  f.db.exec('PRAGMA journal_mode=WAL');
  f.compartment();
  f.memory();
  f.memory({ id: 2, importance: 60 });
  f.memory({ id: 3, importance: 99, expires_at: 1 });
  const reader = createMagicContextReader({ database: f.database });
  const read = (memory) =>
    reader.read({
      ...f.context,
      selection: { content: { summary: 0, memory } },
    });
  const first = await read(1);
  f.db.exec('UPDATE memories SET importance=95 WHERE id=2');
  assert.deepEqual(
    (await read(1)).items.map((item) => item.id),
    ['memory:2'],
  );
  assert.deepEqual(
    first.items.map((item) => item.id),
    ['memory:1'],
  );
  assert.deepEqual((await read(0)).coverage[1], { type: 'memory', selected: 0, total: 2 });
});

test('incompatible stored summaries and expiry values reject', async (t) => {
  const f = await fixture(t);
  f.compartment();
  f.memory();
  const reader = createMagicContextReader({ database: f.database });
  f.db.exec("UPDATE memories SET expires_at='2027-01-01T00:00:00Z'");
  await assert.rejects(reader.read(f.context), /MAGIC_CONTEXT_SCHEMA_MISMATCH/);
  f.db.exec("UPDATE memories SET expires_at=NULL; UPDATE compartments SET p1=x'0102'");
  await assert.rejects(reader.read(f.context), /MAGIC_CONTEXT_SCHEMA_MISMATCH/);
});
