import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

describe('the pg client the dev code imports', () => {
  it('is resolvable (it is not declared in package.json: it comes with @databricks/appkit)', () => {
    const require = createRequire(import.meta.url);
    let resolved: string | undefined;
    try {
      resolved = require.resolve('pg');
    } catch (error) {
      throw new Error(
        `The "pg" package cannot be resolved. Fixture mode and the Postgres tests import it, but package.json does not declare it: it is installed only as a dependency of @databricks/appkit. If an AppKit upgrade dropped it, declare it as a devDependency (a dependency change needs its own task). ${String(error)}`
      );
    }
    expect(resolved).toMatch(/pg/);
  });
});
