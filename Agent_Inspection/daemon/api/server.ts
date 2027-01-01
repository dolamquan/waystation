import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { desktopBridge } from '../notify/desktopBridge.ts';
import type { Tower } from '../tower.ts';
import { UserError } from '../tower.ts';
import { TeamAuthError } from '../teams/teamManager.ts';
import { OpsInputError } from '../ops/templates.ts';
import { LibraryInputError, RequestError } from '../library/types.ts';
import { agentRoutes, libraryRoutes } from './routes/index.ts';
import { VISUAL_FRAME_CSP, VISUAL_FRAME_HTML, VISUAL_FRAME_PATH } from '../research/visualFrame.ts';
import { remoteRoutes } from './routes/remote.ts';
import { RemoteAccess, type RemoteTailnetOptions } from '../remote/remoteAccess.ts';
import { REMOTE_MARK } from '../remote/gateway.ts';
import { teamBridgeRoutes, teamRoutes } from './routes/teams.ts';
import { attachConsoleSocket } from '../pty/ptySocket.ts';
import { workspaceRuntime } from '../files/workspaceRuntime.ts';
import { automationRpc } from '../automation/rpc.ts';
import {
  WS_PROTOCOL, contentSecurityPolicy, isAllowedHost, isAllowedOrigin, tokenFromProtocols, tokensMatch,
} from './security.ts';
import { coalesceLatest } from './coalesce.ts';

/** Longest a fleet change waits before reaching the browser; bursts inside it go out as one message. */
const AGENTS_BROADCAST_MS = 150;

const MAX_BODY_BYTES = 1024 * 1024;
/** Messages may carry up to 8 images of 5 MB each, base64-encoded. */
const MAX_MESSAGE_BODY_BYTES = 56 * 1024 * 1024;
const MESSAGE_ROUTE = /^(?:\/api\/agents\/[^/]+\/instruct|\/api\/files\/write|\/api\/research\/[^/]+\/(?:ask|sources|notes(?:\/[^/]+)?)|\/api\/vaults\/[^/]+\/files)$/;
const MAX_AGENT_BODY_BYTES = 32 * 1024;
/** Fits the longest app question (12,000 characters) in any language. */
const MAX_APP_BODY_BYTES = 64 * 1024;
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
/** A console's own socket: `/pty/<console id>`. Ids are UUIDs. */
const CONSOLE_SOCKET_PATH = /^\/pty\/([A-Za-z0-9-]{1,64})$/;
const BROWSER_SOCKET_PATH = /^\/ws\/browser\/([A-Za-z0-9_-]{1,128})$/;
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.pfb': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

type Handler = (ctx: { params: string[]; body: unknown; req: IncomingMessage; res: ServerResponse }) => unknown;
interface Route { method: string; pattern: RegExp; handler: Handler }

export interface ServerOptions {
  readonly tower: Tower;
  readonly port: number;
  readonly host: string;
  readonly token: string;
  readonly webDist?: string;
  /** Trust the Vite dev server origin. */
  readonly dev?: boolean;
  readonly instance?: { readonly pid: number; readonly startedAt: number };
  /** Built-in Tailscale for remote access; left out, only an external tunnel can publish the gateway. */
  readonly remoteTailnet?: RemoteTailnetOptions;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) tooLarge = true;
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new HttpError(413, 'body too large'));
      if (chunks.length === 0) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const BASE_HEADERS = { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' };

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

function buildRoutes(tower: Tower, instance?: ServerOptions['instance']): Route[] {
  const r = (method: string, path: string, handler: Handler): Route =>
    ({ method, pattern: new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`), handler });
  const bodyOf = (body: unknown) => (body ?? {}) as Record<string, unknown>;
  return [
    r('GET', '/api/health', () => ({ app: 'waystation', ...instance })),
    r('GET', '/api/state', () => tower.state()),
    r('GET', '/api/agents/:id/events', ({ params }) => ({ events: tower.events(params[0]) })),
    r('POST', '/api/agents/:id/stop', async ({ params, body }) => {
      if (bodyOf(body).confirm !== true) throw new UserError('Stopping requires confirm: true.');
      await tower.stopAgent(params[0]);
      return { ok: true };
    }),
    r('POST', '/api/agents/:id/instruct', async ({ params, body }) => ({ ok: true, message: await tower.instruct(params[0], bodyOf(body).text, bodyOf(body).images) })),
    r('POST', '/api/agents/:id/intercept', ({ params, body }) => {
      tower.setIntercept(params[0], bodyOf(body).on === true);
      return { ok: true };
    }),
    r('POST', '/api/agents/:id/review-mode', ({ params, body }) => {
      tower.setReviewMode(params[0], bodyOf(body).on === true);
      return { ok: true };
    }),
    r('POST', '/api/agents/:id/interrupt', async ({ params }) => {
      await tower.interrupt(params[0]);
      return { ok: true };
    }),
    r('POST', '/api/agents/:id/move-to-worktree', async ({ params }) => ({ ok: true, ...(await tower.moveToWorktree(params[0])) })),
    r('POST', '/api/contention/notify', async ({ body }) => ({ ok: true, ...(await tower.notifyContention(bodyOf(body).path)) })),
    r('POST', '/api/agents/:id/delegate', async ({ params, body }) => ({ ok: true, ...(await tower.delegate(params[0], body)) })),
    r('POST', '/api/agents/:id/skills', ({ params, body }) => {
      if (bodyOf(body).confirm !== true) throw new UserError('Attaching a skill requires confirm: true.');
      return { ok: true, target: tower.attachSkill(params[0], bodyOf(body).skillId) };
    }),
    r('POST', '/api/terminal', async ({ body }) => ({ ok: true, ...(await tower.openTerminal(body)) })),
    r('POST', '/api/agents/:id/cli', async ({ params }) => ({ ok: true, ...(await tower.openCli(params[0])) })),
    // Reports from the launcher running in the operator's terminal tab.
    r('POST', '/api/cli/:id/started', ({ params, body }) => {
      tower.cliStarted(params[0], body);
      return { ok: true };
    }),
    r('POST', '/api/cli/:id/ended', ({ params }) => {
      tower.cliEnded(params[0]);
      return { ok: true };
    }),
    // ---- usage, runaway guard, rename, restart, templates, schedules, prerequisites ----
    r('GET', '/api/spend-cap', () => ({ config: tower.ops.spendCap(), status: tower.ops.spendStatus() })),
    r('POST', '/api/spend-cap', ({ body }) => ({ config: tower.ops.setSpendCap(body), status: tower.ops.spendStatus() })),
    r('GET', '/api/usage', ({ req }) => ({ usage: tower.ops.usage(Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('days') ?? 7)) })),
    r('POST', '/api/agents/:id/name', ({ params, body }) => ({ ok: true, name: tower.ops.renameAgent(params[0], bodyOf(body).name) ?? null })),
    r('POST', '/api/agents/:id/restart', async ({ params, body }) => {
      if (bodyOf(body).confirm !== true) throw new UserError('Restarting requires confirm: true.');
      return { ok: true, agent: await tower.ops.restartAgent(params[0], body) };
    }),
    r('POST', '/api/agents/:id/breaker/reset', ({ params }) => {
      tower.ops.resetBreaker(params[0]);
      return { ok: true };
    }),
    r('GET', '/api/templates', () => ({ templates: tower.ops.templates() })),
    r('POST', '/api/templates', ({ body }) => ({ ok: true, template: tower.ops.createTemplate(body) })),
    r('POST', '/api/templates/:id/delete', ({ params }) => {
      tower.ops.deleteTemplate(params[0]);
      return { ok: true };
    }),
    r('GET', '/api/schedules', () => ({ schedules: tower.ops.schedules() })),
    r('POST', '/api/schedules', ({ body }) => ({ ok: true, schedule: tower.ops.createSchedule(body) })),
    r('POST', '/api/schedules/:id/enabled', ({ params, body }) => ({ ok: true, schedule: tower.ops.setScheduleEnabled(params[0], bodyOf(body).enabled === true) })),
    r('POST', '/api/schedules/:id/run', ({ params }) => ({ ok: true, agent: tower.ops.runScheduleNow(params[0]) })),
    r('POST', '/api/schedules/:id/delete', ({ params, body }) => {
      if (bodyOf(body).confirm !== true) throw new UserError('Deleting a schedule requires confirm: true.');
      tower.ops.deleteSchedule(params[0]);
      return { ok: true };
    }),
    r('GET', '/api/prerequisites', () => ({ prerequisites: tower.ops.prerequisites() })),
    r('GET', '/api/skills', () => ({ skills: tower.skills() })),
    r('POST', '/api/managed', ({ body }) => ({ ok: true, agent: tower.launch(body) })),
    r('POST', '/api/interceptions/:id', ({ params, body }) => {
      tower.decide(params[0], body);
      return { ok: true };
    }),
    r('POST', '/api/hooks/install', ({ body }) => {
      if (bodyOf(body).confirm !== true) throw new UserError('Installing hooks requires confirm: true.');
      return { ok: true, ...tower.installHooks() };
    }),
    r('POST', '/api/hooks/uninstall', () => ({ ok: true, ...tower.uninstallHooks() })),
    r('GET', '/api/audit', () => ({ entries: tower.store.auditLog() })),
    ...teamRoutes(tower),
    r('POST', '/hook/event', ({ body }) => {
      tower.handleHookEvent(bodyOf(body));
      return { ok: true };
    }),
    r('POST', '/hook/pretooluse', async ({ body, res }) => {
      const { id, decision } = tower.requestHookDecision(bodyOf(body));
      // If Claude Code gives up (user pressed Esc / session closed), drop the pending request.
      res.on('close', () => { if (id && !res.writableEnded) tower.interceptions.cancel(id); });
      return decision;
    }),
    // Review gate for hook-connected sessions: answers allow or deny without waiting for a person.
    r('POST', '/hook/gate', ({ body }) => tower.reviewGateForHook(bodyOf(body))),
    ...libraryRoutes(tower),
  ];
}

function serveStatic(webDist: string, port: number, urlPath: string, res: ServerResponse): boolean {
  const root = resolve(webDist);
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    throw new HttpError(400, 'bad path');
  }
  const requested = resolve(join(root, normalize(decoded)));
  const inside = requested === root || requested.startsWith(root + sep);
  const file = inside && existsSync(requested) && statSync(requested).isFile() ? requested : join(root, 'index.html');
  if (!existsSync(file)) return false;
  const isHtml = file.endsWith('.html');
  res.writeHead(200, {
    ...BASE_HEADERS,
    'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
    ...(isHtml ? {
      'content-security-policy': contentSecurityPolicy(port),
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      // Browsers look up the hosts of links ahead of a click, and a name can carry text an agent was talked into writing.
      'x-dns-prefetch-control': 'off',
    } : {}),
  });
  res.end(readFileSync(file));
  return true;
}

export function startServer(opts: ServerOptions): Promise<Server> {
  const { tower, port, host, token, webDist, dev = false } = opts;
  const remote = new RemoteAccess({ store: tower.store, localHost: host, localPort: port, token, tailnet: opts.remoteTailnet });
  // Desktop only: the remote gateway refuses every /api/remote route.
  const routes = [...buildRoutes(tower, opts.instance), ...remoteRoutes(remote)];
  const bridgeTeamRoutes = teamBridgeRoutes(tower);
  const bridgeRoutes = agentRoutes(tower);
  tower.teams.setEndpoint(`http://${host}:${port}`);
  tower.library.notifier.setEndpoint(`http://${host}:${port}`);
  tower.library.automation.setEndpoint(`http://${host}:${port}`);
  tower.factory.setEndpoint(`http://${host}:${port}`);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!isAllowedHost(req.headers.host, port) || !isAllowedOrigin(req.headers.origin, port, dev)) {
      sendJson(res, 403, { error: 'forbidden host or origin' });
      return;
    }
    if (url.pathname === '/mcp') {
      const auth = req.headers.authorization;
      const grant = tower.library.automation.authenticate(auth?.startsWith('Bearer ') ? auth.slice(7) : undefined);
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        sendJson(res, 405, { error: 'MCP uses POST; standalone SSE and session deletion are not supported.' });
        return;
      }
      if (!req.headers['content-type']?.startsWith('application/json')) { sendJson(res, 415, { error: 'Use application/json.' }); return; }
      const version = req.headers['mcp-protocol-version'];
      if (version && !['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'].includes(String(version))) {
        sendJson(res, 400, { error: 'Unsupported MCP protocol version.' }); return;
      }
      let body: unknown;
      try { body = await readBody(req, 512 * 1024); }
      catch (error) {
        if (error instanceof HttpError && error.status === 400) { sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
        throw error;
      }
      const response = await automationRpc(tower, body, grant);
      if (response === undefined) { res.writeHead(202, BASE_HEADERS); res.end(); }
      else sendJson(res, 200, response);
      return;
    }
    if (url.pathname.startsWith('/team/')) {
      const teamRoute = bridgeTeamRoutes.find((candidate) => candidate.method === req.method && candidate.pattern.test(url.pathname));
      if (!teamRoute) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      sendJson(res, 200, await teamRoute.handler({ params: [], body: await readBody(req), req, res }));
      return;
    }
    if (url.pathname.startsWith('/agent/')) {
      // Agent bridges (e.g. notify) carry their own per-agent token; each handler checks it.
      const bridgeRoute = bridgeRoutes.find((candidate) => candidate.method === req.method && candidate.pattern.test(url.pathname));
      if (!bridgeRoute) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      // Bridge messages are small (title ≤ 200, body ≤ 8000): don't buffer 1 MB from an unauthenticated caller.
      sendJson(res, 200, await bridgeRoute.handler({ params: [], body: await readBody(req, url.pathname.startsWith('/agent/apps/') ? MAX_APP_BODY_BYTES : MAX_AGENT_BODY_BYTES), req, res }));
      return;
    }
    const isApi = url.pathname.startsWith('/api/') || url.pathname.startsWith('/hook/');
    if (!isApi) {
      if (req.method === 'GET' && url.pathname === VISUAL_FRAME_PATH) {
        res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': VISUAL_FRAME_CSP, 'referrer-policy': 'no-referrer', 'x-dns-prefetch-control': 'off' });
        res.end(VISUAL_FRAME_HTML);
        return;
      }
      // The UI shell is public; the token arrives separately in the URL fragment.
      if (req.method === 'GET' && webDist && serveStatic(webDist, port, url.pathname, res)) return;
      sendJson(res, 404, { error: 'not found (build the web UI with `npm run build`)' });
      return;
    }
    const provided = req.headers['x-tower-token'];
    if (!tokensMatch(Array.isArray(provided) ? provided[0] : provided, token)) {
      sendJson(res, 401, { error: 'missing or invalid token' });
      return;
    }
    const route = routes.find((candidate) => candidate.method === req.method && candidate.pattern.test(url.pathname));
    if (!route) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const params = (route.pattern.exec(url.pathname) ?? []).slice(1).map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        throw new HttpError(400, 'bad path');
      }
    });
    const body = req.method === 'POST' ? await readBody(req, MESSAGE_ROUTE.test(url.pathname) ? MAX_MESSAGE_BODY_BYTES : MAX_BODY_BYTES) : undefined;
    sendJson(res, 200, await route.handler({ params, body, req, res }));
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof RequestError) {
        if (error.retryAfterSeconds !== undefined && !res.headersSent) res.setHeader('retry-after', String(error.retryAfterSeconds));
        sendJson(res, error.status, { error: error.message });
      }
      else if (error instanceof UserError || error instanceof OpsInputError || error instanceof LibraryInputError) {
        sendJson(res, 400, { error: error.message });
      }
      else if (error instanceof TeamAuthError) sendJson(res, 401, { error: error.message });
      else if (error instanceof HttpError) sendJson(res, error.status, { error: error.message });
      else {
        console.error('[api]', req.method, req.url, error);
        sendJson(res, 500, { error: 'internal error' });
      }
    });
  });
  server.on('close', () => { workspaceRuntime.dispose(); void remote.stop(); });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });
  const ptyWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });
  const browserWss = new WebSocketServer({
    noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES,
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });
  server.on('upgrade', (req, socket, head) => {
    // After 'upgrade' Node no longer handles socket errors: a client resetting now must not crash the daemon.
    socket.on('error', () => undefined);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const consoleId = CONSOLE_SOCKET_PATH.exec(url.pathname)?.[1];
    const browserId = BROWSER_SOCKET_PATH.exec(url.pathname)?.[1];
    const ok = (url.pathname === '/ws' || consoleId !== undefined || browserId !== undefined)
      && isAllowedHost(req.headers.host, port)
      && isAllowedOrigin(req.headers.origin, port, dev)
      && tokensMatch(tokenFromProtocols(req.headers['sec-websocket-protocol']), token);
    if (!ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (consoleId !== undefined) {
      ptyWss.handleUpgrade(req, socket, head, (ws) => attachConsoleSocket(ws, tower.consoles, consoleId, { remote: Boolean(req.headers[REMOTE_MARK]) }));
      return;
    }
    if (browserId !== undefined) {
      browserWss.handleUpgrade(req, socket, head, (ws) => { void tower.browsers.attach(ws, browserId); });
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  const broadcast = (message: unknown) => {
    const data = JSON.stringify(message);
    for (const client of wss.clients) if (client.readyState === 1) client.send(data);
  };
  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    // Through the remote gateway the feed is receive-only: a device must never become the desktop
    // notification sink or claim a VS Code terminal session. (The mark can only take rights away.)
    if (!req.headers[REMOTE_MARK]) {
      desktopBridge(ws, tower.library.notifier);
      tower.terminals.attach(ws);
    }
    ws.on('error', (error) => console.error('[ws]', error.message));
    ws.send(JSON.stringify({ type: 'snapshot', ...tower.state() }));
  });
  // Every agent event republishes the whole fleet; batch those so N busy agents don't cost N full lists per event.
  const agentsFeed = coalesceLatest((agents: unknown) => broadcast({ type: 'agents', agents, hooks: tower.hooksState() }), AGENTS_BROADCAST_MS);
  const onAgents = (agents: unknown) => agentsFeed.push(agents);
  const onEvent = (event: unknown) => broadcast({ type: 'event', event });
  const onPending = (pending: unknown) => broadcast({ type: 'pending', pending });
  const onTeams = (teams: unknown) => broadcast({ type: 'teams', teams });
  const onTeamLog = (entry: unknown) => broadcast({ type: 'team_log', entry });
  const onNotification = (entry: unknown) => broadcast({ type: 'notification', entry });
  const onReveal = (reveal: unknown) => broadcast({ type: 'canvas_reveal', reveal });
  const onContention = (contention: unknown) => broadcast({ type: 'contention', contention });
  const onSketch = (change: unknown) => broadcast({ type: 'sketch_changed', change });
  tower.contention.on('changed', onContention);
  tower.library.automation.on('reveal', onReveal);
  tower.library.automation.on('sketch', onSketch);
  tower.library.notifier.on('notification', onNotification);
  tower.registry.on('agents', onAgents);
  tower.registry.on('event', onEvent);
  tower.interceptions.on('changed', onPending);
  tower.teams.on('teams', onTeams);
  tower.teams.on('log', onTeamLog);
  server.on('close', () => {
    agentsFeed.cancel();
    tower.registry.off('agents', onAgents);
    tower.registry.off('event', onEvent);
    tower.interceptions.off('changed', onPending);
    tower.teams.off('teams', onTeams);
    tower.teams.off('log', onTeamLog);
    tower.contention.off('changed', onContention);
    tower.library.notifier.off('notification', onNotification);
    tower.library.automation.off('reveal', onReveal);
    tower.library.automation.off('sketch', onSketch);
    for (const client of wss.clients) client.terminate();
    wss.close();
    for (const client of ptyWss.clients) client.terminate();
    ptyWss.close();
    for (const client of browserWss.clients) client.terminate();
    browserWss.close();
  });

  return new Promise((resolveServer, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { void remote.start().then(() => resolveServer(server)); });
  });
}
