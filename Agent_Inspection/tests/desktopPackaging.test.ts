import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { desktopLaunch, HOOK_NODE_ENV } from '../desktop/packaging.mjs';
import { hookCommand } from '../daemon/hooks/installer.ts';

describe('desktop launch mode', () => {
  it('uses the bundled Node runtime and the prebuilt UI in an installed app', () => {
    const resourcesPath = join('C:', 'Programs', 'Waystation', 'resources');
    const launch = desktopLaunch({ packaged: true, resourcesPath, env: { WAYSTATION_NODE: 'C:/other/node.exe' } });
    const bundled = join(resourcesPath, 'node', 'node.exe');
    expect(launch).toEqual({ nodePath: bundled, buildUi: false, extraEnv: { [HOOK_NODE_ENV]: bundled } });
  });

  it('uses the launcher-provided Node and builds the UI from a source checkout', () => {
    const launch = desktopLaunch({ packaged: false, resourcesPath: 'ignored', env: { WAYSTATION_NODE: 'C:/nodejs/node.exe' } });
    expect(launch).toEqual({ nodePath: 'C:/nodejs/node.exe', buildUi: true, extraEnv: {} });
  });
});

describe('Claude hook command', () => {
  const installDir = 'C:\\Users\\me\\AppData\\Local\\agent-tower\\hooks';
  it('runs Node from PATH for source installs', () => {
    expect(hookCommand(installDir, {})).toBe('node "C:/Users/me/AppData/Local/agent-tower/hooks/claude-hook.mjs"');
  });
  it('runs the bundled Node when the installed app provides one', () => {
    const env = { [HOOK_NODE_ENV]: 'C:\\Programs\\Waystation\\resources\\node\\node.exe' };
    expect(hookCommand(installDir, env)).toBe('"C:/Programs/Waystation/resources/node/node.exe" "C:/Users/me/AppData/Local/agent-tower/hooks/claude-hook.mjs"');
  });
});
