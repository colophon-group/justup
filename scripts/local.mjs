// Start the seeded local run: API, queue runner and the Vite dev server. Ctrl-C stops all three.
import { createServer } from 'vite';
import { LOCAL_ORIGIN, LOCAL_ROOT, LOCAL_WEB_PORT, startLocalRuntime } from '../server/local-runtime.mjs';

const runtime = await startLocalRuntime();
let web;
try {
  web = await createServer({ configFile: `${LOCAL_ROOT}/vite.config.ts`, root: `${LOCAL_ROOT}/web`,
    server: { port: LOCAL_WEB_PORT, proxy: { '/api/v1': { target: runtime.apiUrl } } } });
  await web.listen();
} catch (error) { await web?.close(); await runtime.close(); throw error; }
console.log(`Justup is running at ${LOCAL_ORIGIN} (API ${runtime.apiUrl}). Press Ctrl-C to stop.`);
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  if (stopping) return;
  stopping = true;
  await Promise.allSettled([web.close(), runtime.close()]);
  process.exit(0);
});
