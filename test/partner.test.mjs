import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createPartner } from '../src/partner.mjs';

const sample = JSON.parse(await readFile(new URL('../fixtures/partner.json', import.meta.url), 'utf8'));

async function start(t) {
  const server = await createPartner();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('来源协议保留原始记录、顺序与缺失值', async (t) => {
  const base = await start(t);
  const health = await fetch(base + '/health');
  assert.deepEqual(await health.json(), { status: 'ok' });
  for (const [source, records] of Object.entries(sample.feeds)) {
    assert.ok(records.length > 0);
    const reply = await fetch(`${base}/feeds/${source}`);
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { records });
  }
});

test('每个对端流水独立前进，最终回执可再次查询', async (t) => {
  const base = await start(t);
  const offsets = new Set();
  for (const { source, op, ref, replies } of sample.exchanges) {
    const key = JSON.stringify([source, op, ref]);
    assert.ok(!offsets.has(key), key);
    offsets.add(key);
    assert.ok(replies.length > 0);
    for (const expected of [...replies, replies.at(-1)]) {
      const response = await fetch(`${base}/exchange/${source}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op, ref }),
      });
      assert.equal(response.status, expected.http);
      assert.deepEqual(await response.json(), expected.body);
    }
  }
});

test('没有录入或格式错误的请求不会返回其他流水', async (t) => {
  const base = await start(t);
  const { source, op } = sample.exchanges[0];
  const bad = await fetch(`${base}/exchange/${source}`, { method: 'POST', body: '{' });
  assert.equal(bad.status, 400);
  const missing = await fetch(`${base}/exchange/${source}`, {
    method: 'POST', body: JSON.stringify({ op, ref: 'no-such-reference' }),
  });
  assert.equal(missing.status, 404);
});
