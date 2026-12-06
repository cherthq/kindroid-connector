import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runApp } from './runtime.mjs';

function kin(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('kin', args, { timeout: 125_000, maxBuffer: 1_100_000 }, (error, stdout) => {
      if (error) reject(new Error('kin_command_failed'));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

const adapter = { kin, fetch: globalThis.fetch, now: Date.now, readFile, runId: process.env.KIN_RUN,
  mkdtemp: () => mkdtemp(join(tmpdir(), 'chert-proof-')),
  rm: (path) => rm(path, { recursive: true, force: true }),
};

try {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > 32_000) throw new Error('oversized_trigger');
  }
  const config = JSON.parse(await readFile(new URL('./config.json', import.meta.url), 'utf8'));
  await runApp(JSON.parse(input), { config, adapter });
} catch {
  // Never echo stdin, upstream diagnostics, credentials or conversation text.
  await kin(['end', '--failed', 'Chert request could not start.']).catch(() => {});
  process.exitCode = 1;
}
