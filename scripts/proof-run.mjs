import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { readConfig, reportError } from './config.mjs';
import { check, uuid } from '../src/proof/protocol.mjs';

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    voice: { type: 'string', default: 'connector' }, 'request-id': { type: 'string' },
    'turn-id': { type: 'string' }, out: { type: 'string' }, reconciled: { type: 'boolean', default: false },
  } });
  const config = await readConfig();
  const base = process.env.PROOF_OPERATOR_ORIGIN ?? 'http://127.0.0.1:8787';
  const url = new URL(base);
  check(url.origin === base && !url.username && !url.password &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))), 'invalid_origin');
  const headers = { Authorization: `Bearer ${config.operatorToken}` };
  let path; let body; let method = 'GET';
  const command = positionals[0] ?? 'status';
  if (command === 'status') path = '/operator/status';
  else if (command === 'turn') {
    let text = '';
    for await (const chunk of process.stdin) { text += chunk; check(text.length <= 8000); }
    check(text.trim().length > 0);
    path = '/operator/turns'; method = 'POST'; body = { text, voice: values.voice };
    headers['Idempotency-Key'] = uuid(values['request-id'] ?? randomUUID());
    // Print the safe operation ID before dispatch so an ambiguous CLI result can be reconciled.
    console.log(`Request ID: ${headers['Idempotency-Key']}`);
  } else if (command === 'cancel' || command === 'revoke') {
    check(command !== 'cancel' || values.reconciled, 'reconciliation_required');
    path = `/operator/${command}`; method = 'POST'; body = {};
  } else if (command === 'result' || command === 'audio') {
    path = `/operator/turns/${uuid(values['turn-id'])}${command === 'audio' ? '/audio' : ''}`;
  } else throw new Error('invalid_command');
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, redirect: 'error',
    signal: AbortSignal.timeout(20_000), body: body ? JSON.stringify(body) : undefined });
  if (command === 'audio' && response.ok) {
    check(values.out, 'output_required');
    await writeFile(values.out, Buffer.from(await response.arrayBuffer()), { flag: 'wx', mode: 0o600 });
    console.log('Private audio saved. This is native MP3 transport, not a FaceTime latency measurement.');
  } else {
    const result = await response.json();
    console.log(JSON.stringify(result, null, 2));
    if (!response.ok) process.exitCode = 1;
  }
} catch (error) { reportError(error); }
