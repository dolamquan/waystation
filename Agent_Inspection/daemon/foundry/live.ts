import { statSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, loadConfig, type Config, type RepoConfig } from './config.ts';
import { publishers, type Publisher } from './publisher.ts';

/** The config as it is now, so a repo added from Waystation works without a restart. A broken edit keeps the last good one. */
export function liveConfig(home: string, onMistake: (message: string) => void): () => Config {
  const path = join(home, 'config.yml');
  let current = loadConfig(home);
  let mistake = '';
  let changedAt = statSync(path).mtimeMs;
  return () => {
    const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? changedAt;
    if (modified === changedAt) return current;
    try {
      current = loadConfig(home);
      changedAt = modified;
      mistake = '';
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      // Tried again next time: the file may only have been busy.
      if (error.message !== mistake) onMistake(error.message);
      mistake = error.message;
    }
    return current;
  };
}

export function livePublishers(live: () => Config): (repo: RepoConfig) => Publisher {
  let config = live();
  let find = publishers(config);
  return repo => {
    const latest = live();
    if (latest !== config) { config = latest; find = publishers(latest); }
    return find(repo);
  };
}
