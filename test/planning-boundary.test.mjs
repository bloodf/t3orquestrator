import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

test('planning domain imports only planning policies and pure evidence parsing', () => {
  const domain = new URL('../lib/domain/planning/', import.meta.url);
  const evidence = new URL('../../evidence-check.mjs', domain).href;
  for (const name of readdirSync(domain, { recursive: true }).filter((n) => n.endsWith('.mjs'))) {
    const file = new URL(name, domain);
    const source = readFileSync(file, 'utf8');
    for (const [, spec] of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/g)) {
      assert.ok(spec.startsWith('.'), `${name} imports ${spec}`);
      const target = new URL(spec, file).href;
      assert.ok(target.startsWith(domain.href) || target === evidence, `${name} imports ${spec}`);
    }
    assert.doesNotMatch(source, /\bprocess\s*[.[]/);
  }
});
