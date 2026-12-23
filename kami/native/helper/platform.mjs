// Where KamiBrowser keeps its data on each platform, and how a client checks
// the kami-agent/1 discovery file (<user-data>/<profile>/KamiAgentEndpoint.json)
// before it sends the credential inside it. Ships with launcher.mjs and
// binding.mjs; kami/agent and kami/mcp import it from the repository.
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Directory for KamiBrowser's own files (the debug SDK override lives here). */
export function appDataDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'KamiBrowser');
  if (platform === 'linux') return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'KamiBrowser');
  return join(home, 'Library/Application Support/KamiBrowser');
}

/** Chromium user data directory: one subdirectory per environment (profile). */
export function userDataDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.KAMI_BROWSER_USER_DATA_DIR) return env.KAMI_BROWSER_USER_DATA_DIR;
  // Windows Chromium keeps profiles below "User Data"; macOS and Linux directly in the app directory.
  if (platform === 'win32') return join(appDataDir({ platform, env, home }), 'User Data');
  return appDataDir({ platform, env, home });
}

/** Discovery file of the default environment's broker. */
export function defaultEndpoint(options) {
  return join(userDataDir(options), 'Default', 'KamiAgentEndpoint.json');
}

// The Windows broker listens on a local named pipe. Anything else, in
// particular \\server\pipe\..., would send the credential off this machine.
const LOCAL_PIPE = /^\\\\\.\\pipe\\[^\\/]+$/;

/**
 * Returns why the endpoint must not be used, or null when it is acceptable.
 * POSIX: the file must belong to this user with mode 0600 (the socket lives in
 * a private directory). Windows has no POSIX modes; the profile directory is
 * private to the user and the pipe admits only that user, so the check is that
 * the address really is a local pipe.
 */
export function endpointProblem(info, config, { platform = process.platform, uid = process.getuid?.() } = {}) {
  if (platform === 'win32') {
    if (typeof config?.socket !== 'string' || !LOCAL_PIPE.test(config.socket)) return 'The native endpoint must name a local named pipe (\\\\.\\pipe\\...).';
    return null;
  }
  if (info.uid !== uid || (info.mode & 0o077)) return 'The native endpoint must be owned by this user with mode 0600.';
  return null;
}
