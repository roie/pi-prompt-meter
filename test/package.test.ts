import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

test('tests against Pi 1.10 and documents its minimum runtime versions', () => {
  assert.equal(packageJson.devDependencies['@earendil-works/pi-coding-agent'], '^1.10.0');
  assert.equal(packageJson.devDependencies['@earendil-works/pi-tui'], '^1.10.0');
  assert.match(readme, /Pi `>= 1\.10\.0`/);
  assert.match(readme, /Node\.js `>= 22\.19\.0`/);
  assert.equal(packageJson.engines.node, '>=22.19.0');
});

test('requires Pi and TUI 1.10 or later', () => {
  assert.equal(packageJson.peerDependencies['@earendil-works/pi-coding-agent'], '>=1.10.0');
  assert.equal(packageJson.peerDependencies['@earendil-works/pi-tui'], '>=1.10.0');
});
