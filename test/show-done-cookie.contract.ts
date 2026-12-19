import assert from 'node:assert/strict';

type Choices = { readonly showDone: boolean; readonly showClosed: boolean };

export function contract(impl: { readHistoryPreferences(cookie: string | undefined): Choices }): void {
  function check(header: string | undefined, showDone: boolean, showClosed: boolean) {
    assert.deepEqual(impl.readHistoryPreferences(header), { showDone, showClosed }, JSON.stringify(header));
  }
  check('devmesh_show_closed=1; devmesh_show_done=1', true, true);
  check('devmesh_show_closed=1; devmesh_show_done=1; devmesh_show_done=1', false, true);
  check('devmesh_show_done= 1', false, false);
  check('devmesh_show_done=1; devmesh_show_done', false, false);
  check(undefined, false, false);
  check('devmesh_show_done=1', true, false);
  check('devmesh_show_done=1 ; devmesh_show_closed=1', false, true);
  check('devmesh_show_done; devmesh_show_done=1', false, false);

  check('devmesh_show_done =1', false, false);
  check('devmesh_show_done=1; devmesh_show_done ', false, false);

  let seed = 741;
  function next(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  }
  const key = 'devmesh_show_done';
  const suffixes = ['=1', '=0', '', '=', '= 1', '=1 ', '=\t1', '=1\t', '="1"', '=%31', '=1=1', '=01'];
  for (let i = 0; i < 144; i++) {
    const closed = next(2) === 1;
    const parts = ['sid=' + next(1000), key + '_extra=1', 'DEVMESH_SHOW_DONE=1', 'devmesh_show_closed=' + Number(closed)];
    const suffix = suffixes[i % suffixes.length];
    const mode = Math.floor(i / suffixes.length) % 4;
    if (mode !== 0) parts.splice(next(parts.length + 1), 0, key + suffix);
    if (mode === 2) parts.unshift(key + '=1');
    if (mode === 3) parts.push(key + '=1');
    check(parts.join([';', '; ', ';\t'][next(3)]), mode === 1 && suffix === '=1', closed);
  }
}
