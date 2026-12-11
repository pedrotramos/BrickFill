import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('zod-config', () => {
  it('is the first import of the client entry, so it runs before any schema is built', () => {
    const main = readFileSync(join(__dirname, 'main.tsx'), 'utf8');
    const imports = [...main.matchAll(/^import\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]/gm)].map((match) => match[1]);
    expect(imports[0]).toBe('./zod-config');
  });

  it('turns jitless mode on, so Zod never probes eval', async () => {
    const { core } = await import('zod');
    await import('./zod-config');
    expect(core.globalConfig.jitless).toBe(true);
  });
});
