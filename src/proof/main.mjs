import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { configPath, readConfig, reportError } from '../../scripts/config.mjs';
import { check } from './protocol.mjs';
import { openProofStore } from './store.mjs';
import { createProofService } from './service.mjs';

let store;
try {
  const config = await readConfig();
  store = await openProofStore({ directory: join(dirname(configPath()), 'journal'), sealKey: Buffer.from(config.sealKey, 'base64') });
  const service = await createProofService({ ...config, store });
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, service.handler);
  const port = Number(process.env.PROOF_PORT ?? 8787);
  check(Number.isSafeInteger(port) && port > 0 && port <= 65535);
  // Expose through an explicit private-pilot HTTPS tunnel; never bind the LAN by default.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  console.log(`Private proof receiver listening on 127.0.0.1:${port}. No FaceTime or dialing is enabled.`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await service.close();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void stop().catch(reportError); });
} catch (error) {
  if (store) await store.close().catch(() => {});
  reportError(error);
}
