import assert from 'node:assert/strict';

type Match = { rank: 0 | 1 | 2; excerpt?: string };
type Matcher = (value: string, withExcerpt?: boolean) => Match | null;

export function contract(impl: { compileSearch(query: string): Matcher | null }): void {
  const compile = (q: string) => {
    const match = impl.compileSearch(q);
    assert.ok(match);
    return match;
  };
  for (const q of ['', ' \t\n ', '\u00a0']) assert.equal(impl.compileSearch(q), null);
  const cafe = compile('  CAFÉ\tPlan ');
  assert.deepEqual(['café\n PLAN', 'Café plan B', 'A café plan', 'Cafe plan'].map(s => cafe(s)), [{ rank: 0 }, { rank: 1 }, { rank: 2 }, null]);
  assert.deepEqual(compile('a.*[b]')('A.*[B]'), { rank: 0 });
  assert.equal(compile('a.*[b]')('axxb'), null);
  assert.equal(compile('red blue')('red fast blue', true), null);
  const kelvin = compile('k');
  for (let i = 0; i < 2; i++) assert.deepEqual(kelvin('K'), { rank: 0 });
  const go = compile('go now');
  assert.deepEqual(go('  We\n GO\tNOW twice  ', true), { rank: 2, excerpt: 'We GO NOW twice' });
  assert.deepEqual(go('GO NOW then go now', true), { rank: 1, excerpt: 'GO NOW then go now' });
  assert.deepEqual(go('GO NOW then go now'), { rank: 1 });
  const mix = compile('mix');
  for (const [left, right] of [[33, 34], [32, 32]]) {
    const value = '😀'.repeat(left) + 'MiX' + 'é'.repeat(right);
    assert.deepEqual(mix(value, true), { rank: 2, excerpt: (left > 32 ? '…' : '') + '😀'.repeat(32) + 'MiX' + 'é'.repeat(32) + (right > 32 ? '…' : '') });
  }
  const long = 'A'.repeat(100);
  assert.deepEqual(compile(long.toLowerCase())(long, true), { rank: 0, excerpt: long });
  let seed = 87;
  function draw(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * n);
  }
  for (let i = 0; i < 100; i++) {
    const token = ['Q+', 'Q?', 'Q$', 'Q[', 'Q\\', 'Q.'][draw(6)] + draw(999);
    const left = draw(3) === 0 ? 0 : draw(85);
    const right = draw(3) === 0 ? 0 : draw(85);
    const a = ['😀', 'x'][draw(2)];
    const b = ['é', '🚲'][draw(2)];
    const phrase = token + ' End';
    const value = '\t' + a.repeat(left) + token + '\n\u00a0End' + b.repeat(right) + '\r';
    const matcher = compile('  ' + token.toLowerCase() + '\tEND ');
    const rank = left ? 2 : right ? 1 : 0;
    const excerpt = (left > 32 ? '…' : '') + a.repeat(Math.min(32, left)) + phrase + b.repeat(Math.min(32, right)) + (right > 32 ? '…' : '');
    assert.deepEqual(matcher(value, true), { rank, excerpt });
    assert.deepEqual(matcher(value, false), { rank });
    assert.equal(matcher(value.replace('End', 'other End')), null);
  }
}
