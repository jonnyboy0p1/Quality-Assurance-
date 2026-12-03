'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('piles bridge consumes dashboard backfill jobs and acknowledges completion', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'qualitybridge.user.js'), 'utf8');

  assert.match(script, /function runPilesBackfill\s*\(/);
  assert.match(script, /pendingPilesBackfill/);
  assert.match(script, /action:\s*'piles-backfill-ack'/);
});
