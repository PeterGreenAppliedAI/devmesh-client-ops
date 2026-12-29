import assert from 'node:assert/strict';

export function contract(impl: { acceptsOpsContentType(values: readonly string[]): boolean }): void {
  const run = (values: string[], expected: boolean) => assert.equal(impl.acceptsOpsContentType(values), expected, JSON.stringify(values));
  const json = 'application/json';
  const head = json + '; charset=';
  run([head + '"UTF-8'], false);
  run([head + 'UTF-8"'], false);
  run([json, 'text/plain'], false);
  run([json, json], false);
  run(['Application/JSON ; Charset = "UTF-8"'], true);
  run([json], true);
  run([head + 'utf-8'], true);
  run([], false);
  run(['application/x-www-form-urlencoded'], false);
  let seed = 1435;
  function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 8;
  }
  const gap = () => ['', ' ', '\t', ' \t '][next() % 4];
  const mix = (s: string) => Array.from(s, c => next() % 2 ? c.toUpperCase() : c).join('');
  for (let i = 0; i < 24; i++) {
    const type = gap() + mix(json) + gap();
    const prefix = type + ';' + gap() + mix('charset') + gap() + '=' + gap();
    const value = mix('utf-8');
    const valid = prefix + (i % 2 ? value : '"' + value + '"') + gap();
    run([type], true);
    run([valid], true);
    run([valid, type], false);
    run(['text/plain', valid], false);
    run([prefix + '"' + value], false);
    run([prefix + value + '"'], false);
    run([prefix + 'utf-16'], false);
    run([valid + ';charset=utf-8'], false);
    run([valid + ';profile=x'], false);
    run([type + ', ' + json], false);
    run([type + ';'], false);
  }
}
