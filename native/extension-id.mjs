/**
 * Print the extension id Chrome derives for an unpacked extension in a given folder.
 *
 * Chrome hashes the absolute folder path as UTF-16LE and maps the first 32 hex digits
 * of the SHA-256 digest onto a-p. The native messaging host manifest needs that exact
 * id in `allowed_origins`; without it Chrome answers
 * "Specified native messaging host not found." even when the registry key is correct.
 *
 * Usage: node extension-id.mjs "C:\path\to\extension"
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const input = process.argv[2];
if (!input) {
  console.error('Usage: node extension-id.mjs "<extension folder>"');
  process.exit(1);
}

const absolute = resolve(input);
const id = [...createHash('sha256').update(Buffer.from(absolute, 'utf16le')).digest('hex').slice(0, 32)]
  .map((digit) => String.fromCharCode(97 + parseInt(digit, 16)))
  .join('');

process.stdout.write(`${id}\n`);
