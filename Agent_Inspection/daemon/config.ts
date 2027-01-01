import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const LOCAL_APP_DATA = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');

/** Runtime state lives outside OneDrive to avoid sync churn and SQLite lock issues. */
const DEFAULT_HOME = join(LOCAL_APP_DATA, 'agent-tower');
export const TOWER_HOME = process.env.AGENT_TOWER_HOME ?? DEFAULT_HOME;
/** False for test and demo copies, which run with their own data folder. The desktop app always passes the folder. */
export const usesDefaultHome = resolve(TOWER_HOME) === resolve(DEFAULT_HOME);

export const paths = {
  towerHome: TOWER_HOME,
  daemonInfo: join(TOWER_HOME, 'daemon.json'),
  channelsInfo: join(TOWER_HOME, 'channels.json'),
  mcpInfo: join(TOWER_HOME, 'mcp.json'),
  interceptDir: join(TOWER_HOME, 'intercept'),
  hooksInstallDir: join(TOWER_HOME, 'hooks'),
  backupsDir: join(TOWER_HOME, 'backups'),
  database: join(TOWER_HOME, 'tower.db'),
  /** Team member worktrees (outside OneDrive, like the rest of the runtime state). */
  teamsDir: join(TOWER_HOME, 'teams'),
  /** One-time tickets for sessions opened in the operator's terminal (they can hold a team token). */
  cliTicketsDir: join(TOWER_HOME, 'cli-tickets'),
  /** Skills created in Waystation, one folder per skill holding SKILL.md. */
  skillsLibraryDir: join(TOWER_HOME, 'library', 'skills'),
  /** Context docs (.md) agents read before their task. */
  docsDir: join(TOWER_HOME, 'library', 'docs'),
  /** Files attached to schedules as resources, one folder per schedule. */
  resourcesDir: join(TOWER_HOME, 'library', 'resources'),
  /** Research projects: one folder each, holding its sources, notes and conversation. */
  researchDir: join(TOWER_HOME, 'research'),
  /** Search index over vaults and research projects. Rebuilt from the files when it is missing. */
  libraryIndexFile: join(TOWER_HOME, 'library-index.db'),
  /** Images pasted into the message composer; messages reference them by path. */
  attachmentsDir: join(TOWER_HOME, 'attachments'),
  /** Per-launch generated plugin folders (the skills an agent was given). */
  loadoutsDir: join(TOWER_HOME, 'loadouts'),
  /** Secret values (MCP tokens, webhook URLs, SMTP passwords). Never returned by the API. */
  secretsFile: join(TOWER_HOME, 'secrets.json'),
  /** Console board specs (kind, folder, name) so consoles can be offered back after a restart. */
  consolesFile: join(TOWER_HOME, 'consoles.json'),
  claudeHome: process.env.CLAUDE_HOME ?? join(homedir(), '.claude'),
  codexHome: process.env.CODEX_HOME ?? join(homedir(), '.codex'),
} as const;

export const claudePaths = {
  sessions: join(paths.claudeHome, 'sessions'),
  projects: join(paths.claudeHome, 'projects'),
  settings: join(paths.claudeHome, 'settings.json'),
  skills: join(paths.claudeHome, 'skills'),
  plugins: join(paths.claudeHome, 'plugins'),
} as const;

export const DAEMON_PORT = Number(process.env.AGENT_TOWER_PORT ?? 4317);
export const DAEMON_HOST = '127.0.0.1';

export const timings = {
  claudeRegistryPollMs: 1500,
  codexScanPollMs: 3000,
  processScanPollMs: 4000,
  codexLiveWindowMs: 60 * 60 * 1000,
  codexBusyWindowMs: 20 * 1000,
  /** A finished editor thread has no liveness signal of its own; hide it after this much quiet. */
  codexIdleWindowMs: 10 * 60 * 1000,
  hookDecisionTimeoutMs: 570_000,
  eventRetentionMs: 7 * 24 * 60 * 60 * 1000,
} as const;

/** Env var set on agents launched by the tower so the global hook ignores them. */
export const MANAGED_ENV_FLAG = 'AGENT_TOWER_MANAGED';

/** Env var naming a managed agent's own id, so tools it runs (the channel CLI) can say which session they speak for. */
export const AGENT_ID_ENV = 'WAYSTATION_AGENT_ID';
