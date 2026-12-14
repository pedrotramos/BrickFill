import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const root = process.cwd();
const dist = join(root, 'dist');
// the last two are the development CSP (server/dev/csp.ts): the HMR websocket source and the plugin that makes the preamble
const FORBIDDEN = /X-Dev-User|BRICKFILL_FIXTURE|dev\/setup|ws:\/\/localhost|@vitejs\/plugin-react/i;

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

/** The same check QA runs: `npm run build:server && rg -n "X-Dev-User|BRICKFILL_FIXTURE|dev/setup" dist` prints nothing. */
describe('the production server build', () => {
  beforeAll(() => {
    execFileSync('npm', ['run', 'build:server'], { cwd: root, stdio: 'pipe' });
  }, 240_000);

  it('has no dev directory', () => {
    expect(existsSync(join(dist, 'dev'))).toBe(false);
  });

  it('has no file that mentions the identity bypass, the fixture flag or the dev setup', () => {
    const offenders = files(dist).filter((file) => FORBIDDEN.test(readFileSync(file, 'utf8')));
    expect(offenders.map((file) => file.slice(root.length + 1))).toEqual([]);
  });

  it('still has the production entry and the routes', () => {
    expect(existsSync(join(dist, 'server.js'))).toBe(true);
    expect(existsSync(join(dist, 'routes', 'registry.js'))).toBe(true);
  });
});
