import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Replica, sync } from '../src/tinysync.js';

function pair() {
  const dir = mkdtempSync(join(tmpdir(), 'tinysync-'));
  const a = new Replica(join(dir, 'laptop.db'), 'laptop');
  const b = new Replica(join(dir, 'desktop.db'), 'desktop');
  return { a, b, done: () => { a.close(); b.close(); rmSync(dir, { recursive: true }); } };
}

test('a change on one machine shows up on the other', () => {
  const { a, b, done } = pair();
  a.put('note:1', { text: 'buy milk' });
  sync(a, b);
  assert.deepEqual(b.get('note:1'), { text: 'buy milk' });
  done();
});

test('edits on both sides to different rows are all kept', () => {
  const { a, b, done } = pair();
  a.put('note:1', { text: 'from laptop' });
  b.put('note:2', { text: 'from desktop' });
  sync(a, b);
  assert.deepEqual(a.all(), b.all());
  assert.equal(Object.keys(a.all()).length, 2);
  done();
});

test('both sides edit the same row: they agree on the later edit', () => {
  const { a, b, done } = pair();
  a.put('note:1', { text: 'v0' });
  sync(a, b);
  a.put('note:1', { text: 'laptop edit' });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // 5 ms later
  b.put('note:1', { text: 'desktop edit (later)' });
  sync(a, b);
  assert.deepEqual(a.all(), b.all());
  assert.deepEqual(a.get('note:1'), { text: 'desktop edit (later)' });
  done();
});

test('deletes sync too', () => {
  const { a, b, done } = pair();
  a.put('note:1', { text: 'temp' });
  sync(a, b);
  b.delete('note:1');
  sync(a, b);
  assert.equal(a.get('note:1'), undefined);
  done();
});

test('syncing again sends nothing new', () => {
  const { a, b, done } = pair();
  a.put('note:1', { text: 'x' });
  sync(a, b);
  assert.deepEqual(sync(a, b), { intoA: 0, intoB: 0 });
  done();
});

test('changes travel through a middle machine', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinysync-'));
  const [a, hub, c] = ['a', 'hub', 'c'].map((s) => new Replica(join(dir, `${s}.db`), s));
  a.put('note:1', { text: 'from a' });
  sync(a, hub);
  sync(hub, c);
  assert.deepEqual(c.get('note:1'), { text: 'from a' });
  [a, hub, c].forEach((r) => r.close());
  rmSync(dir, { recursive: true });
});
