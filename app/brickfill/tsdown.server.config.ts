import { defineConfig } from 'tsdown';

export default defineConfig({
  // The production entry only. Nothing it imports reaches server/dev (local development starts from
  // server/dev/main.ts, run by tsx), so with unbundle the build emits no dev file; build-artifact.test.ts keeps it so.
  entry: 'server/server.ts',
  unbundle: true,
  external: (id) => /^[^./]/.test(id) || id.includes('/node_modules/'),
  tsconfig: 'tsconfig.server.json',
  outExtensions: () => ({
    js: '.js',
  }),
});
