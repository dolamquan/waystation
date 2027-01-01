/**
 * Ask a deployed Waystation agent a question from your own Node.js server.
 *
 *   AGENT_URL=http://127.0.0.1:4317/agent/apps/<id>/runs AGENT_KEY=<app key> node examples/ask-agent.mjs "Your question"
 *
 * Create both values in Architecture → Agents → Triggers → Application (own questions).
 */
const WAIT_SECONDS = 60;
const GIVE_UP_AFTER_MS = 10 * 60_000;

async function call(url, key, init = {}) {
  const response = await fetch(url, { ...init, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } });
  const data = await response.json();
  if (!response.ok) throw new Error(`Waystation answered ${response.status}: ${data.error}`);
  return data;
}

/** Returns the agent's answer. Long runs are collected with follow-up requests. */
export async function askAgent(url, key, input) {
  const deadline = Date.now() + GIVE_UP_AFTER_MS;
  let run = await call(`${url}?wait=${WAIT_SECONDS}`, key, { method: 'POST', body: JSON.stringify({ input }) });
  while (!run.finished) {
    if (run.status === 'waiting_approval') throw new Error(`Run ${run.runId} needs an approval in Waystation. Collect it later with GET ${url}/${run.runId}.`);
    if (Date.now() > deadline) throw new Error(`Run ${run.runId} is still working. Collect it later with GET ${url}/${run.runId}.`);
    run = await call(`${url}/${run.runId}?wait=${WAIT_SECONDS}`, key);
  }
  if (run.status !== 'succeeded') throw new Error(run.error ?? `The run ended as ${run.status}.`);
  return run.output;
}

if (process.argv[2]) {
  const { AGENT_URL, AGENT_KEY } = process.env;
  if (!AGENT_URL || !AGENT_KEY) throw new Error('Set AGENT_URL and AGENT_KEY.');
  try { console.log(await askAgent(AGENT_URL, AGENT_KEY, process.argv[2])); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
