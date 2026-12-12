#!/usr/bin/env node
import { parseArgs } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ACTIONS } from '../src/core/permissions.mjs';
import {
  readOwnerConfig,
  registryDirectory,
  validateOwnerConfig,
} from '../src/core/owner-config.mjs';
import { readHttpToken } from '../src/mcp/http-config.mjs';
import {
  assertNativeDirectory,
  assertPrivateDirectory,
  atomicJson,
  ifMissing,
  writeNewFile,
} from '../src/core/storage.mjs';
import { fitsSocketPath, privateDirectory } from '../src/runtime/attachments.mjs';
import { resolvePiLaunch } from '../src/runtime/pi-installation.mjs';

const src = path.resolve(import.meta.dirname, '../src');
const companionEntry = path.join(src, 'attach-extension.mjs');

function defaultStateDir() {
  if (process.env.XDG_STATE_HOME) return path.join(process.env.XDG_STATE_HOME, 'pi-mcp-bridge');
  if (process.platform === 'darwin')
    return path.join(os.homedir(), 'Library', 'Application Support', 'pi-mcp-bridge');
  return path.join(os.homedir(), '.local', 'state', 'pi-mcp-bridge');
}

function defaultAgentDir() {
  return process.env.PI_CODING_AGENT_DIR
    ? path.resolve(process.env.PI_CODING_AGENT_DIR)
    : path.join(os.homedir(), '.pi', 'agent');
}

async function canonicalEnsureDir(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return fs.realpath(dir);
}

function configArgs(args, options) {
  const file = args[0]?.startsWith('-') ? undefined : args[0];
  const { values: flags } = parseArgs({
    args: file === undefined ? args : args.slice(1),
    options: { json: { type: 'boolean' }, ...options },
  });
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const configPath = path.resolve(file ?? path.join(base, 'pi-mcp-bridge', 'owner.json'));
  return { flags, configPath };
}

export async function initConfig(args = []) {
  const { flags, configPath } = configArgs(args, {
    project: { type: 'string' },
    sessions: { type: 'string' },
    state: { type: 'string' },
    'http-port': { type: 'string' },
    force: { type: 'boolean' },
    'allow-command': { type: 'boolean', default: false },
    'allow-delete': { type: 'boolean', default: false },
  });
  const configDir = await canonicalEnsureDir(path.dirname(configPath));
  const resolvedConfig = path.join(configDir, path.basename(configPath));

  const existing = await fs.lstat(resolvedConfig).catch(ifMissing);
  if (existing && !flags.force)
    throw new Error(`Config already exists at ${resolvedConfig}. Pass --force to overwrite.`);
  if (existing && !existing.isFile()) throw new Error(`Expected a regular file: ${resolvedConfig}`);

  const project = await fs.realpath(flags.project ?? process.cwd());
  if (!(await fs.stat(project)).isDirectory()) throw new Error(`Not a directory: ${project}`);

  const sessionsDir = await canonicalEnsureDir(
    flags.sessions ?? path.join(defaultAgentDir(), 'sessions'),
  );
  const stateDir = await canonicalEnsureDir(flags.state ?? defaultStateDir());

  let attachmentDir;
  if (!fitsSocketPath(registryDirectory({ stateDir }))) {
    const home = path.join(os.homedir(), '.pi-mcp-ipc');
    attachmentDir = await canonicalEnsureDir(
      fitsSocketPath(home) ? home : path.join('/tmp', `pm-ipc-${process.getuid()}`),
    );
  }

  const config = {
    stateDir,
    ...(attachmentDir ? { attachmentDir } : {}),
    sessionRoots: [sessionsDir],
    folders: [{ path: project }],
    defaults: Object.fromEntries(ACTIONS.map((action) => [action, false])),
    grants: [
      {
        folder: project,
        list: true,
        read: true,
        send: true,
        stop: true,
        create: true,
        command: flags['allow-command'],
        delete: flags['allow-delete'],
      },
    ],
  };

  const tokenFile = path.join(configDir, 'bridge-token');
  if (flags['http-port'] !== undefined)
    config.http = { port: Number(flags['http-port']), tokenFile };
  validateOwnerConfig(config);
  if (config.http) {
    if (tokenFile === resolvedConfig) throw new Error('Config and token paths must differ');
    if (await fs.lstat(tokenFile).catch(ifMissing)) await readHttpToken(tokenFile);
    else await writeNewFile(tokenFile, randomBytes(32).toString('base64url') + '\n');
  }

  if (flags.force) await atomicJson(resolvedConfig, config);
  else await writeNewFile(resolvedConfig, JSON.stringify(config, null, 2) + '\n');

  const result = {
    configPath: resolvedConfig,
    project,
    sessionRoots: config.sessionRoots,
    stateDir,
    ...(config.http ? { httpPort: config.http.port, tokenFile } : {}),
    mcpClientConfig: {
      command: 'node',
      args: [path.join(src, 'server.mjs'), resolvedConfig],
    },
    piCompanionExtension: companionEntry,
  };

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }

  console.log(`Created ${resolvedConfig}`);
  if (config.http) console.log(`HTTP token at ${tokenFile} (port ${config.http.port})`);
  console.log('\n1) Add to your MCP client (Claude Desktop, Claude Code, Cursor, Pi, etc.):');
  console.log(JSON.stringify(result.mcpClientConfig, null, 2));
  console.log('\n2) Optional: register live TUI companion in ~/.pi/agent/settings.json:');
  console.log(JSON.stringify({ extensions: [companionEntry] }, null, 2));
  console.log(`\n3) Verify setup:\n   pi-mcp-bridge doctor ${resolvedConfig}`);
  return result;
}

export async function runDoctor(args = []) {
  const { flags, configPath } = configArgs(args);
  const checks = [];
  const record = (name, ok, detail, warn = false) =>
    checks.push({ name, status: ok ? 'ok' : warn ? 'warn' : 'fail', detail });

  const [major, minor] = process.versions.node.split('.').map(Number);
  record(
    'node',
    major > 22 || (major === 22 && minor >= 19),
    `v${process.versions.node} (requires >=22.19.0)`,
  );
  record(
    'platform',
    process.platform === 'linux' || process.platform === 'darwin',
    process.platform,
  );

  let loaded;
  try {
    loaded = await readOwnerConfig(configPath);
    record('owner.json', true, loaded.resolved);
  } catch (error) {
    record('owner.json', false, `${configPath}: ${error.code ?? error.message}`);
  }

  async function checkDirectory(name, dir, validate) {
    try {
      await validate(dir);
      record(name, true, dir);
    } catch (error) {
      record(name, false, `${dir}: ${error.code ?? error.message}`);
    }
  }

  if (loaded) {
    const { config } = loaded;
    await checkDirectory('stateDir', config.stateDir, async (dir) => {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await assertPrivateDirectory(dir);
    });
    for (const root of config.sessionRoots)
      await checkDirectory('sessionRoot', root, assertNativeDirectory);
    await checkDirectory('attachmentDir', registryDirectory(config), privateDirectory);

    try {
      const { installation } = await resolvePiLaunch(config);
      record('pi', true, `${installation.command} (${installation.version})`);
    } catch (error) {
      record('pi', false, error.code ?? error.message);
    }

    if (config.http) {
      try {
        await readHttpToken(config.http.tokenFile);
        record('http', true, `127.0.0.1:${config.http.port} (token verified)`);
      } catch (error) {
        record('http', false, error.code ?? error.message);
      }
    }

    const agentDir = config.piRuntime?.agentDir ?? defaultAgentDir();
    const settingsFile = path.join(agentDir, 'settings.json');
    try {
      const settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
      const registered =
        Array.isArray(settings.extensions) &&
        settings.extensions.some((entry) => path.resolve(agentDir, entry) === companionEntry);
      record(
        'tui-companion',
        registered,
        registered
          ? `registered in ${settingsFile}`
          : `not registered in ${settingsFile} (optional; needed for live Pi TUI control)`,
        true,
      );
    } catch {
      record('tui-companion', false, `could not read ${settingsFile} (optional)`, true);
    }
  }

  const ok = checks.every((c) => c.status !== 'fail');
  if (flags.json) {
    console.log(JSON.stringify({ ok, checks }, null, 2));
  } else {
    for (const check of checks) {
      const tag = check.status === 'ok' ? 'OK  ' : check.status === 'warn' ? 'WARN' : 'FAIL';
      console.log(`[${tag}] ${check.name}: ${check.detail}`);
    }
  }
  if (!ok) process.exitCode = 1;
  return { ok, checks };
}

function forward(script, [file, ...args]) {
  const child = spawn(process.execPath, [path.join(src, script), path.resolve(file), ...args], {
    stdio: 'inherit',
  });
  const onSigint = () => child.kill('SIGINT');
  const onSigterm = () => child.kill('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  child.once('exit', (code, signal) => {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

function requireArgs(args, min, hint) {
  if (args.length < min || args.slice(0, min).some((a) => !a || a.startsWith('--'))) {
    throw new Error(`Missing required arguments.\nUsage: pi-mcp-bridge ${hint}`);
  }
}

function usage() {
  console.log(`pi-mcp-bridge — MCP bridge for native local Pi sessions

Usage:
  pi-mcp-bridge init [owner.json] [--project DIR] [--http-port PORT] [--allow-command] [--allow-delete] [--force]
  pi-mcp-bridge doctor [owner.json] [--json]
  pi-mcp-bridge stdio <owner.json>
  pi-mcp-bridge http <owner.json>
  pi-mcp-bridge proxy <owner.json>
  pi-mcp-bridge open <owner.json> <session_id>
  pi-mcp-bridge release <owner.json> <session_id> [--interrupt]
  pi-mcp-bridge reset <owner.json> <session_id> --confirm-local-closed`);
}

const transports = { stdio: 'server.mjs', http: 'http-server.mjs', proxy: 'stdio-proxy.mjs' };

export async function runCli([command, ...args] = process.argv.slice(2)) {
  if (command === undefined || command === '--help' || command === '-h') return usage();
  if (command === 'init') return initConfig(args);
  if (command === 'doctor') return runDoctor(args);
  if (Object.hasOwn(transports, command)) {
    requireArgs(args, 1, `${command} <owner.json>`);
    return forward(transports[command], args);
  }
  if (!['open', 'release', 'reset'].includes(command))
    throw new Error(`Unknown command: ${command}`);
  requireArgs(args, 2, `${command} <owner.json> <session_id>`);
  if (command === 'open') return forward('open.mjs', args);
  return forward('owner-runtime.mjs', [args[0], command, ...args.slice(1)]);
}

if (import.meta.main) {
  runCli().catch((error) => {
    console.error(error.message ?? error);
    process.exitCode = 1;
  });
}
