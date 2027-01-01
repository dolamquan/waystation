import type { Tower } from '../../tower.ts';
import { OvernightLoop } from '../../overnight/overnightLoop.ts';
import { bodyOf, r, type Route } from './route.ts';

/** The overnight improvement loop. Every route is Full-only for remote devices (the access default). */
export function overnightRoutes(tower: Tower, loop = new OvernightLoop({ store: tower.store })): Route[] {
  return [
    r('GET', '/api/overnight', () => ({ overnight: loop.view() })),
    r('POST', '/api/overnight/config', ({ body }) => {
      const overnight = loop.configure(bodyOf(body).stateDir);
      tower.store.audit('overnight_config', overnight.stateDir ?? '', {});
      return { ok: true, overnight };
    }),
    r('POST', '/api/overnight/plan', ({ body }) => {
      const { goals, baseGoals, newTasks } = bodyOf(body);
      const overnight = loop.savePlan({ goals, baseGoals, newTasks });
      tower.store.audit('overnight_plan', overnight.stateDir ?? '', {});
      return { ok: true, overnight };
    }),
    r('POST', '/api/overnight/run', () => {
      const overnight = loop.start();
      tower.store.audit('overnight_run', overnight.stateDir ?? '', {});
      return { ok: true, overnight };
    }),
    r('POST', '/api/overnight/stop', () => {
      const overnight = loop.stop();
      tower.store.audit('overnight_stop', overnight.stateDir ?? '', {});
      return { ok: true, overnight };
    }),
  ];
}
