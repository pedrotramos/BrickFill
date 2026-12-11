import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const REQUIRED = ['files', 'lakebase', 'server'];

type Manifest = { plugins: Record<string, { requiredByTemplate?: boolean }> };

/**
 * The AppKit plugins the app cannot run without stay `requiredByTemplate` in appkit.plugins.json. `npm run sync`
 * (prebuild and predev) regenerates that file, and AppKit infers the requirement from plugin usages in server.ts,
 * which only calls startServer() since the dev entry was split out; so the sync script must state them.
 */
describe('appkit.plugins.json keeps files, lakebase and server required', () => {
  it('as the sync script of package.json generates it', () => {
    const script = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> })
      .scripts.sync!;
    const [command, subcommand, ...rest] = script.split(/\s+/).slice(1);
    const args = [command!, subcommand!, ...rest.filter((arg) => arg !== '--write' && arg !== '--silent'), '--json'];
    const output = execFileSync('npm', ['exec', '--', 'appkit', ...args], { cwd: root, encoding: 'utf8' });
    const manifest = JSON.parse(output.slice(output.indexOf('{'))) as Manifest;
    for (const plugin of REQUIRED) expect(manifest.plugins[plugin]?.requiredByTemplate, plugin).toBe(true);
  }, 60_000);

  it('in the committed file', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'appkit.plugins.json'), 'utf8')) as Manifest;
    for (const plugin of REQUIRED) expect(manifest.plugins[plugin]?.requiredByTemplate, plugin).toBe(true);
  });
});
