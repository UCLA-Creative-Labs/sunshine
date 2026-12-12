// Issue bodies are written by anyone who can open an issue, so the marker
// parser must be strict and fast on hostile input.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const m = await loadTypeScript(new URL('../src/lib/github/pushMarker.ts', import.meta.url), {});
const at = '2026-12-11T12:00:00.000Z';

test('a marker the route appends round-trips', () => {
  const body = m.appendPushMarker('Details', 42, at);
  assert.deepEqual(m.parsePushMarker(body), { taskId: 42, pendingAt: at });
  assert.equal(m.stripPushMarker(body), 'Details');
});

for (const [name, body] of [
  ['non-timestamp time', '<!-- sunshine-push task=1 at=garbage -->'],
  ['impossible date', '<!-- sunshine-push task=1 at=2026-13-45T12:00:00.000Z -->'],
  ['year 0000, which Postgres rejects', '<!-- sunshine-push task=1 at=0000-01-01T00:00:00.000Z -->'],
  ['task id beyond int4', '<!-- sunshine-push task=100000000000000000000 at=2026-12-11T12:00:00.000Z -->'],
  ['empty task id', '<!-- sunshine-push task= at=2026-12-11T12:00:00.000Z -->'],
  ['no body', null],
  ['empty body', ''],
]) {
  test(`a malformed marker (${name}) is treated as no marker`, () => {
    assert.equal(m.parsePushMarker(body), null);
  });
}

test('the marker is stripped even when text was added below it on GitHub', () => {
  const body = `${m.appendPushMarker('Details', 42, at)}\n\nEdited on GitHub`;
  assert.equal(m.stripPushMarker(body).includes('sunshine-push'), false);
  assert.match(m.stripPushMarker(body), /^Details\s+Edited on GitHub$/);
});

test('a marker pasted into the description does not override the route marker', () => {
  const body = m.appendPushMarker('See <!-- sunshine-push task=7 at=2026-12-11T11:00:00.000Z --> here', 42, at);
  assert.deepEqual(m.parsePushMarker(body), { taskId: 42, pendingAt: at });
});

test('stripping keeps leading indentation of the description', () => {
  assert.equal(m.stripPushMarker(m.appendPushMarker('    indented code', 42, at)), '    indented code');
});

test('bodies without a marker are left untouched', () => {
  assert.equal(m.stripPushMarker('Trailing space kept  '), 'Trailing space kept  ');
  assert.equal(m.stripPushMarker(null), null);
});

for (const filler of [' ', '\n']) {
  test(`a maximum-size body of ${JSON.stringify(filler)} parses in linear time`, () => {
    const body = `x${filler.repeat(65_534)}y`;
    const start = performance.now();
    m.parsePushMarker(body);
    m.stripPushMarker(body);
    assert.ok(performance.now() - start < 100, `took ${performance.now() - start}ms`);
  });
}
