import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

async function source(name) {
  return JSON.parse(await readFile(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
}

test('调解资料的入口能按两侧关联，终端保留晚报时间', async () => {
  const [rooms, offers, authority, partner] = await Promise.all(
    ['spaces', 'offers', 'authority', 'partner'].map(source));
  for (const event of partner.feeds['door-slips']) {
    const visit = offers.find((x) => x.visit === event.visit);
    const room = rooms.find((x) => x.room === visit.room);
    assert.ok([room.firstEntrance, room.otherEntrance].includes(event.entrance));
    assert.ok(event.occurredAt <= event.receivedAt);
  }
  assert.ok(partner.feeds['door-slips'].some((x) => x.receivedAt > x.occurredAt));
  for (const notice of partner.feeds['protection-register']) {
    assert.ok(notice.contactBetween.every((actor) => authority.some((x) => x.case === notice.case && x.actor === actor)));
  }
});
