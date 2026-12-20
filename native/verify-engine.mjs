#!/usr/bin/env node
/**
 * Verify an installed FUTURE XY Download Engine without Chrome.
 *
 *   node verify-engine.mjs [--dir <host folder>] [--timeout <ms>]
 *
 * Spawns fxy-engine.mjs from the host folder with the same Chrome native-messaging
 * framing, sends one "ping" request and prints a JSON result:
 *   { "ok": true, "data": { ... } }  or  { "ok": false, "error": "..." }
 *
 * Exit code 0 means the engine answered and the ping reports ready=true.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

const hostDir = resolve(argValue('--dir', dirname(fileURLToPath(import.meta.url))));
const timeout = Math.max(1000, Number(argValue('--timeout', '30000')) || 30000);
const enginePath = join(hostDir, 'fxy-engine.mjs');

function finish(result, code) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(code);
}

if (!existsSync(enginePath)) {
  finish({ ok: false, error: `fxy-engine.mjs was not found in ${hostDir}.` }, 1);
}

let child;
try {
  child = spawn(process.execPath, [enginePath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env }
  });
} catch (error) {
  finish({ ok: false, error: `The engine could not be started: ${error.message}` }, 1);
}

let buffer = Buffer.alloc(0);
let stderr = '';
let done = false;
const timer = setTimeout(() => {
  if (done) return;
  done = true;
  try {
    child.kill();
  } catch (error) {
    /* already gone */
  }
  finish({ ok: false, error: 'The engine did not answer in time.' }, 1);
}, timeout);

child.stderr.on('data', (chunk) => {
  stderr = `${stderr}${chunk}`.slice(-2000);
});

child.stdout.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0);
    if (buffer.length < 4 + length) return;
    const body = buffer.subarray(4, 4 + length).toString('utf8');
    buffer = buffer.subarray(4 + length);
    let message;
    try {
      message = JSON.parse(body);
    } catch (error) {
      continue;
    }
    if (done || !message || message.event) continue;
    done = true;
    clearTimeout(timer);
    try {
      child.stdin.end();
      child.kill();
    } catch (error) {
      /* already gone */
    }
    if (!message.ok) finish({ ok: false, error: String(message.error || 'The engine reported an error.') }, 1);
    const ready = message.data?.ready === true;
    finish({ ok: ready, data: message.data, error: ready ? null : 'One or more engine components are missing.' }, ready ? 0 : 2);
    return;
  }
});

child.on('error', (error) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  finish({ ok: false, error: `The engine could not run: ${error.message}` }, 1);
});

child.on('close', (code) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  finish({ ok: false, error: `The engine closed before it answered (exit ${code}). ${stderr.trim()}`.trim() }, 1);
});

const payload = Buffer.from(JSON.stringify({ id: 'verify-1', action: 'ping', params: {} }), 'utf8');
const header = Buffer.alloc(4);
header.writeUInt32LE(payload.length, 0);
try {
  child.stdin.write(Buffer.concat([header, payload]));
} catch (error) {
  if (!done) {
    done = true;
    clearTimeout(timer);
    finish({ ok: false, error: `Could not send the ping request: ${error.message}` }, 1);
  }
}
