// Prints the address of the Waystation running on this server. It contains the access token, so do not share it.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const home = process.env.AGENT_TOWER_HOME ?? join(homedir(), '.waystation');
try {
  const { port, token } = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8'));
  process.stdout.write(`http://127.0.0.1:${port}/#token=${token}\n`);
} catch {
  process.stderr.write('Waystation is not running here. Look at: journalctl --user -u waystation -n 50\n');
  process.exitCode = 1;
}
