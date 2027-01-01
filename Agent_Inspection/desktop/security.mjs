export function isStationUrl(value, origin) {
  try {
    const url = new URL(value);
    return url.origin === origin && url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/' && !url.username && !url.password;
  } catch { return false; }
}

const LOOPBACK_HOST = /^(localhost|127\.|\[?::1\]?)/i;

/**
 * The address to hand to the system browser, or undefined to refuse it. Only http(s) without credentials. Loopback
 * addresses (an agent's dev server, say) are refused unless `allowLoopback` is set, and even then never on one of
 * `blockedPorts`, so a link can't send the browser to Waystation's own daemon.
 * @param {unknown} value
 * @param {{ allowLoopback?: boolean, blockedPorts?: ReadonlyArray<string | number> }} [options]
 * @returns {string | undefined}
 */
export function externalUrl(value, { allowLoopback = false, blockedPorts = [] } = {}) {
  if (typeof value !== 'string' || value.length > 8192) return undefined;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined;
    if (LOOPBACK_HOST.test(url.hostname)) {
      const port = url.port || (url.protocol === 'https:' ? '443' : '80');
      if (!allowLoopback || blockedPorts.map(String).includes(port)) return undefined;
    }
    return url.href;
  } catch { return undefined; }
}

/** Writing to the clipboard (a copy button, a terminal selection) is the one permission Waystation's own page gets. */
export function allowedPermission(permission, requestingUrl, origin) {
  return permission === 'clipboard-sanitized-write' && Boolean(origin) && isStationUrl(requestingUrl, origin);
}

export function trustedSender(event, window, origin) {
  return Boolean(window && !window.isDestroyed() && event.sender === window.webContents
    && event.senderFrame === window.webContents.mainFrame && isStationUrl(event.senderFrame.url, origin));
}

/** Baseline a snapshot; notify only on newly raised attention, including guards. */
export class AttentionTracker {
  keys = new Set();
  primed = false;

  update(agents, pending) {
    const keys = new Set([
      ...pending.map((item) => `approval:${item.id}`),
      ...agents.filter((agent) => agent.status === 'waiting').map((agent) => `waiting:${agent.id}`),
      ...agents.filter((agent) => agent.breaker && agent.breaker.level !== 'ok').map((agent) => `guard:${agent.id}:${agent.breaker.level}:${agent.breaker.since}`),
    ]);
    const raised = this.primed && [...keys].some((key) => !this.keys.has(key));
    this.keys = keys;
    this.primed = true;
    const approvalAgents = new Set(pending.map((item) => item.agentId));
    return {
      raised,
      busy: agents.filter((agent) => agent.status === 'busy').length,
      attention: agents.filter((agent) => agent.status === 'waiting' || approvalAgents.has(agent.id) || (agent.breaker && agent.breaker.level !== 'ok')).length,
      approvals: pending.length,
    };
  }
}
