import type { Tower } from '../../tower.ts';
import { ProjectFolderError, ProjectFolders } from '../../files/projectFolders.ts';
import { UserError } from '../../userError.ts';
import { bodyOf, r, type Route } from './route.ts';

/** Expected refusals (bad name, missing folder, already exists) become 400s with their message. */
function guarded<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ProjectFolderError) throw new UserError(error.message);
    throw error;
  }
}

/** Opening folders as workspaces from Waystation, so agents can be launched there without another editor. */
export function projectFolderRoutes(tower: Tower): Route[] {
  const folders = new ProjectFolders(tower.store);
  return [
    r('GET', '/api/project-folders', () => ({ folders: folders.list() })),
    r('POST', '/api/project-folders', ({ body }) => guarded(() => {
      const folder = folders.open(bodyOf(body));
      tower.store.audit(folder.created ? 'project_folder_create' : 'project_folder_open', folder.path, {});
      return { ok: true, folder };
    })),
    r('POST', '/api/project-folders/:id/forget', ({ params }) => {
      const removed = folders.forget(params[0]);
      if (removed) tower.store.audit('project_folder_forget', params[0], {});
      return { ok: true, removed };
    }),
  ];
}
