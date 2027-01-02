import { dashboard, split } from '../../foundry/archive.ts';
import { foundryActivity, foundryBoard, foundryChanges, foundryTicket } from '../../foundry/board.ts';
import { foundryHome } from '../../foundry/config.ts';
import { actOnRepo, actOnTicket, addIdea, addLesson, addTicket, archiveFinished, forgetLesson, isRefusal, lessons, setPaused, switchOff, switchOn, wakeAgent } from '../../foundry/control.ts';
import { addGitHubRepo, connectGitHub, gitHubState, startGitHubSetup } from '../../foundry/github.ts';
import { helping, joinCenter, leaveCenter, setHelping } from '../../foundry/helpers/joined.ts';
import { computers, inviteHelper } from '../../foundry/helpers/overview.ts';
import { removeHelper } from '../../foundry/helpers/registry.ts';
import { connectPhone, disconnectPhone } from '../../foundry/phone/link.ts';
import { addRepo } from '../../foundry/repos.ts';
import { UserError } from '../../userError.ts';
import { r, type Handler, type Route } from './route.ts';

/** Foundry's own refusals are answers for the operator, not server faults. */
const route = (method: string, path: string, handler: Handler): Route => r(method, path, async context => {
  try {
    return await handler(context);
  } catch (error) {
    if (isRefusal(error)) throw new UserError((error as Error).message);
    throw error;
  }
});

function numberIn(value: string | undefined): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new UserError('Give a ticket or run number.');
  return id;
}

/** The Foundry tab. Full-only for remote devices (the access default). `audit` records what the operator did. */
export function foundryRoutes(audit: (kind: string, subject: string) => void, home = foundryHome()): Route[] {
  return [
    route('GET', '/api/foundry', () => ({ foundry: dashboard(foundryBoard(home, Date.now())) })),
    route('GET', '/api/foundry/archive', () => ({ tickets: split(foundryBoard(home, Date.now()).tickets).hidden })),
    route('POST', '/api/foundry/archive', () => {
      const count = archiveFinished(home, Date.now());
      audit('foundry_archive_finished', String(count));
      return { ok: true, count };
    }),
    route('GET', '/api/foundry/tickets/:id', ({ params }) => ({ ticket: foundryTicket(home, numberIn(params[0])) })),
    route('GET', '/api/foundry/tickets/:id/changes', async ({ params }) => ({ changes: await foundryChanges(home, numberIn(params[0])) })),
    route('GET', '/api/foundry/runs/:id/activity', ({ params }) => ({ activity: foundryActivity(home, numberIn(params[0])) })),
    route('POST', '/api/foundry/ideas', ({ body }) => {
      const id = addIdea(home, body, Date.now());
      audit('foundry_idea', String(id));
      return { ok: true, id };
    }),
    route('POST', '/api/foundry/repos', async ({ body }) => {
      const name = await addRepo(home, body);
      audit('foundry_repo', name);
      return { ok: true, name };
    }),
    route('GET', '/api/foundry/github', async () => ({ github: await gitHubState(home) })),
    route('POST', '/api/foundry/github/setup', async () => {
      const url = await startGitHubSetup(home);
      audit('foundry_github_setup', home);
      return { ok: true, url };
    }),
    route('POST', '/api/foundry/github/app', async ({ body }) => {
      await connectGitHub(home, body);
      audit('foundry_github_connect', home);
      return { ok: true };
    }),
    route('POST', '/api/foundry/github/repos', async ({ body }) => {
      const name = await addGitHubRepo(home, body);
      audit('foundry_repo', name);
      return { ok: true, name };
    }),
    route('GET', '/api/foundry/computers', () => ({ computers: computers(home, Date.now()) })),
    route('POST', '/api/foundry/computers/invite', () => {
      const invitation = inviteHelper(home, Date.now());
      audit('foundry_helper_invite', home);
      return { ok: true, ...invitation };
    }),
    route('POST', '/api/foundry/computers/:id/remove', ({ params }) => {
      removeHelper(home, params[0]!);
      audit('foundry_helper_remove', params[0]!);
      return { ok: true };
    }),
    route('POST', '/api/foundry/helping/join', async ({ body }) => {
      await joinCenter(home, body);
      audit('foundry_help_join', home);
      return { ok: true };
    }),
    route('POST', '/api/foundry/helping/settings', ({ body }) => {
      setHelping(home, body);
      audit('foundry_help_settings', home);
      return { ok: true };
    }),
    route('POST', '/api/foundry/helping/leave', () => {
      leaveCenter(home);
      audit('foundry_help_leave', home);
      return { ok: true };
    }),
    route('GET', '/api/foundry/lessons', () => ({ lessons: lessons(home) })),
    route('POST', '/api/foundry/lessons', ({ body }) => {
      addLesson(home, body, Date.now());
      audit('foundry_lesson', (body as { repo: string }).repo);
      return { ok: true };
    }),
    route('POST', '/api/foundry/lessons/:id/forget', ({ params }) => {
      const id = numberIn(params[0]);
      forgetLesson(home, id);
      audit('foundry_lesson_forget', String(id));
      return { ok: true };
    }),
    route('POST', '/api/foundry/tickets', ({ body }) => {
      const id = addTicket(home, body, Date.now());
      audit('foundry_add', String(id));
      return { ok: true, id };
    }),
    route('POST', '/api/foundry/tickets/:id/action', ({ params, body }) => {
      const id = numberIn(params[0]);
      actOnTicket(home, id, body, Date.now());
      audit(`foundry_${(body as { action: string }).action}`, String(id));
      return { ok: true };
    }),
    route('POST', '/api/foundry/repos/action', ({ body }) => {
      const repo = actOnRepo(home, body);
      audit(`foundry_repo_${(body as { action: string }).action}`, repo);
      return { ok: true };
    }),
    route('POST', '/api/foundry/start', () => {
      if (helping(home)) throw new UserError('This computer helps another one. Disconnect it under Computers before running Foundry here.');
      switchOn(home);
      audit('foundry_start', home);
      return { ok: true };
    }),
    route('POST', '/api/foundry/stop', () => {
      switchOff(home);
      audit('foundry_stop', home);
      return { ok: true };
    }),
    route('POST', '/api/foundry/agents/:name/wake', ({ params }) => {
      wakeAgent(home, params[0]);
      audit('foundry_wake', params[0]!);
      return { ok: true };
    }),
    route('POST', '/api/foundry/pause', () => {
      setPaused(home, true);
      audit('foundry_pause', home);
      return { ok: true };
    }),
    route('POST', '/api/foundry/resume', () => {
      setPaused(home, false);
      audit('foundry_resume', home);
      return { ok: true };
    }),
    route('POST', '/api/foundry/phone/connect', async ({ body }) => {
      await connectPhone(home, body, Date.now());
      audit('foundry_phone_connect', home);
      return { ok: true };
    }),
    route('POST', '/api/foundry/phone/disconnect', () => {
      disconnectPhone(home);
      audit('foundry_phone_disconnect', home);
      return { ok: true };
    }),
  ];
}
