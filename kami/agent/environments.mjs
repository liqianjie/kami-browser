// KamiBrowser environments are Chromium profiles. Each loaded profile runs its own
// kami-agent/1 broker and writes <user-data>/<profile>/KamiAgentEndpoint.json.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { userDataDir as platformUserDataDir } from '../native/helper/platform.mjs';

export const userDataDir = () => platformUserDataDir();

export async function listEnvironments(root = userDataDir()) {
  let state = {};
  try {
    state = JSON.parse(await readFile(join(root, 'Local State'), 'utf8'));
  } catch {
    // No Local State yet: fall back to profile directories with a broker.
  }
  const cache = { ...(state?.profile?.info_cache ?? {}) };
  // A profile created moments ago may not be in Local State yet; its broker
  // endpoint file already marks it as an open environment.
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && !(entry.name in cache) &&
        await stat(join(root, entry.name, 'KamiAgentEndpoint.json')).then((file) => file.isFile(), () => false)) cache[entry.name] = {};
  }
  const environments = [];
  for (const [id, info] of Object.entries(cache)) {
    if (!/^[A-Za-z0-9 _-]{1,64}$/.test(id)) continue;
    const endpoint = join(root, id, 'KamiAgentEndpoint.json');
    const open = await stat(endpoint).then((file) => file.isFile(), () => false);
    environments.push({ id, name: info?.name || id, endpoint, open });
  }
  environments.sort((a, b) => (a.id === 'Default' ? -1 : b.id === 'Default' ? 1 : a.id.localeCompare(b.id)));
  return environments;
}

export async function environmentEndpoint(id, root = userDataDir()) {
  const match = (await listEnvironments(root)).find((environment) => environment.id === id);
  if (!match) {
    const error = new Error(`Unknown environment ${id}. Call environments_list for valid ids.`);
    error.code = 'UNKNOWN_ENVIRONMENT';
    throw error;
  }
  if (!match.open) {
    const error = new Error(`Environment "${match.name}" is not open in KamiBrowser. Open a window in that environment first.`);
    error.code = 'ENVIRONMENT_CLOSED';
    throw error;
  }
  return match.endpoint;
}
