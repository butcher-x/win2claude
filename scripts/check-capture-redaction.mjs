#!/usr/bin/env node

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { containsUnredactedSecret } from '../src/protocol/trace/redact.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEXT_CAPTURE_DIRS = [
  path.join(ROOT, 'docs', 'captures', 'windsurf-full-20260520-1243'),
];

function shouldScanTextCapture(file) {
  return file.endsWith('.decode.txt') || file.endsWith('README.md');
}

async function* walk(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(file);
    else yield file;
  }
}

async function main() {
  const offenders = [];
  for (const dir of TEXT_CAPTURE_DIRS) {
    for await (const file of walk(dir)) {
      if (!shouldScanTextCapture(file)) continue;
      const text = await fs.readFile(file, 'utf8');
      if (containsUnredactedSecret(text)) offenders.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(offenders, [], `unredacted secrets found: ${offenders.join(', ')}`);
  console.log('capture redaction check passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
