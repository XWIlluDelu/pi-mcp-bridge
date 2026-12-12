import { shortTempDir } from './fixtures/temp-dir.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { initConfig, runDoctor, runCli } from '../bin/pi-mcp-bridge.mjs';

test('CLI init and doctor create and validate a working owner configuration', async (t) => {
  const root = await shortTempDir('pi-bridge-cli-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});

  const sessions = path.join(root, 'sessions');
  const configFile = path.join(root, 'cfg', 'owner.json');
  const common = ['--project', root, '--sessions', sessions, '--json'];
  const args = [configFile, ...common, '--state', path.join(root, 'state'), '--http-port', '43211'];
  const attempts = await Promise.allSettled([initConfig(args), initConfig(args)]);
  const successes = attempts.filter((attempt) => attempt.status === 'fulfilled');
  assert.equal(successes.length, 1);
  const created = successes[0].value;
  assert.equal(created.httpPort, 43211);
  for (const flag of ['allow-command', 'allow-delete', 'force'])
    await assert.rejects(initConfig([configFile, `--${flag}=false`]), {
      code: 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE',
    });

  const { grants } = JSON.parse(await fs.readFile(configFile, 'utf8'));
  assert.equal(grants[0].command, false);
  assert.equal(grants[0].delete, false);

  const token = await fs.readFile(created.tokenFile, 'utf8');
  await assert.rejects(
    initConfig([configFile, ...common, '--force', '--state', sessions]),
    /OVERLAPPING_STORAGE/,
  );
  await initConfig([...args, '--force', '--allow-command']);
  const updated = JSON.parse(await fs.readFile(configFile, 'utf8'));
  assert.equal(updated.grants[0].command, true);
  assert.equal(await fs.readFile(created.tokenFile, 'utf8'), token);
  updated.piRuntime = { agentDir: root };
  await fs.writeFile(configFile, JSON.stringify(updated));
  const extensions = [path.relative(root, created.piCompanionExtension)];
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({ extensions }));
  const report = await runDoctor([configFile, '--json']);
  assert.ok(report.ok);
  assert.equal(report.checks.find((c) => c.name === 'tui-companion').status, 'ok');

  // Long state paths still need room for a Unix socket.
  const longState = path.join(root, 'Application Support', 'x'.repeat(80));
  const longCfg = path.join(root, 'cfg2', 'owner.json');
  const prevHome = process.env.HOME;
  process.env.HOME = root;
  try {
    await initConfig([longCfg, ...common, '--state', longState]);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
  const { attachmentDir } = JSON.parse(await fs.readFile(longCfg, 'utf8'));
  assert.ok(attachmentDir.startsWith(root));
  assert.ok(Buffer.byteLength(path.join(attachmentDir, '2147483647-12345678.sock')) <= 100);
  assert.equal((await runDoctor([longCfg, '--json'])).ok, true);

  await assert.rejects(runCli(['stdio']), /Missing required arguments/);
  await assert.rejects(runCli(['release', configFile]), /Missing required arguments/);
  await assert.rejects(runCli(['unknown-subcmd']), /Unknown command/);
});
