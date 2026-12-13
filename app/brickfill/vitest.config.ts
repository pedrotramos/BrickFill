import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@': path.resolve(__dirname, './client/src') } },
  test: {
    include: ['client/src/**/*.test.ts', 'server/**/*.test.ts'],
    environment: 'node',
    // appkit-ui >= 0.112 imports `echarts-for-react/esm/core` without an extension, which Node's resolver rejects.
    // Inlining it lets Vite resolve it, as the app build does.
    server: { deps: { inline: ['@databricks/appkit-ui'] } },
  },
});
