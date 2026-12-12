#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

npm run check
npm test

node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
assert.equal(manifest.name, '@local/dsh-agent-bus')
assert.equal(manifest.type, 'module')
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
assert.match(readFileSync('cordis.patch.yml', 'utf8'), /id: dsh-agent-bus/)
for (const locale of ['en', 'zh']) {
  const data = JSON.parse(readFileSync(`locale/${locale}.json`, 'utf8'))
  assert.equal(typeof data.meta.title, 'string')
  assert.equal(typeof data.meta.description, 'string')
  assert.equal(data.meta.detail, 'docs/DETAIL.md')
}
const icon = readFileSync('icon.svg', 'utf8')
assert.match(icon, /<svg/)
assert.match(icon, /viewBox="0 0 36 36"/)
assert.ok(statSync('icon.svg').size < 256 * 1024)
assert.ok(statSync('docs/DETAIL.md').size > 0)
console.log('package metadata: PASS')
NODE

python3 scripts/context_index.py >/dev/null
printf 'PASS: agent-bus static checks, tests, metadata, and ledger index\n'
