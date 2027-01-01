import { join } from 'node:path';

/** Tells the daemon which Node runs Claude Code hooks, so installed apps work without Node on PATH. */
export const HOOK_NODE_ENV = 'WAYSTATION_HOOK_NODE';

/**
 * How the desktop shell starts the daemon in each distribution.
 * An installed app carries its own Node runtime (resources/node/node.exe) and a prebuilt UI;
 * a source checkout uses the Node that launched `npm run desktop` and builds the UI on demand.
 * @param {{ packaged: boolean, resourcesPath: string, env: NodeJS.ProcessEnv | Record<string, string | undefined> }} options
 * @returns {{ nodePath: string | undefined, buildUi: boolean, extraEnv: Record<string, string> }}
 */
export function desktopLaunch({ packaged, resourcesPath, env }) {
  if (!packaged) return { nodePath: env.WAYSTATION_NODE, buildUi: true, extraEnv: {} };
  const nodePath = join(resourcesPath, 'node', 'node.exe');
  return { nodePath, buildUi: false, extraEnv: { [HOOK_NODE_ENV]: nodePath } };
}
