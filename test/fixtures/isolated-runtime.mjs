import path from 'node:path';
import { installation } from './pi.mjs';
// An external CLI supplies all native regression APIs and execution.
export const nativePiCli = installation.cliPath;
// Tests select isolation explicitly. Daily runtime defaults must remain native.
export function isolatedRuntime(dir) {
  return {
    piExecutable: nativePiCli,
    piRuntime: { agentDir: path.join(dir, 'isolated-agent'), inheritEnv: [], tools: [] },
    piArgs: [
      '--session-dir',
      path.join(dir, 'sessions'),
      '--offline',
      '--no-context-files',
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
    ],
  };
}
