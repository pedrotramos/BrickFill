import { startServer } from './app';

// Production entry (`npm start`, built to dist/server.js). Local development starts from server/dev/main.ts instead,
// which is not part of this build.
void startServer();
