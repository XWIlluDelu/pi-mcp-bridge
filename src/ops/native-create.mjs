// Resolve a fresh identity in the same cwd/environment as the owned Pi. No
// extensions, credentials or model runtime are loaded by this preparation step.
import path from 'node:path';
import { loadPiSdk } from '../runtime/pi-installation.mjs';

try {
  const { args, parentSession, sdkEntry } = JSON.parse(process.argv[2]);
  const { SessionManager, SettingsManager, parseArgs } = await loadPiSdk({ sdkEntry });
  const cwd = process.cwd();
  const parsed = parseArgs(args);
  const sessionDir =
    parsed.sessionDir ||
    process.env.PI_CODING_AGENT_SESSION_DIR ||
    SettingsManager.create(cwd).getSessionDir();
  // Pi chooses the path and identity. Its directory may not exist until the first write.
  const manager = SessionManager.create(cwd, sessionDir, { parentSession });
  const file = path.resolve(manager.getSessionFile());
  console.log(JSON.stringify({ file, header: manager.getHeader() }));
} catch (error) {
  console.log(JSON.stringify({ error: error.code ?? error.message }));
}
