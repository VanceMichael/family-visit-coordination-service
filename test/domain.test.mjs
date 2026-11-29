import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import {
  consentEvidence, diffOffers, entranceFor, evaluateVisit, isFullyConfirmed,
  partyView, proxySideOf, reconcileTimeline, slipNoticeConflict,
} from '../src/domain.mjs';

const fixturesDir = new URL('../fixtures/', import.meta.url);

async function freshStore() {
  return Store.load(fixturesDir);
}

const AT = '2027-03-20T08:00:00Z'; // 保护通知生效前的评估时刻

test('只改监督员姓名：面谈承诺未变，旧确认延续，无需重新确认', async () => {
  const store = await freshStore();
  // fixtures 已有 V1 v1(direct) 与 v2(proxy)，监督员单改用 v3
  const v2 = store.offerAt('V1', 2);
  const v3 = { ...v2, version: 3, supervision: 'staff-2' };
  const diff = diffOffers(v2, v3);
  assert.equal(diff.commitmentChanged, false);
  assert.equal(diff.supervisorOnly, true);

  store.addOffer(v3);
  const evidence = consentEvidence('V1', 3, store);
  // adult-a 签过 v2；adult-b 从未签过 v2 链，不能延续
  assert.deepEqual(evidence.map((e) => [e.actor, e.status]), [
    ['adult-a', 'carried'],
    ['adult-b', 'missing'],
  ]);
  assert.equal(isFullyConfirmed('V1', store), false);

  // 双方都签过的安排上做监督员单改：两人的确认一起延续（V2 只有 v1）
  const fresh = await freshStore();
  const base = fresh.offerAt('V2', 1);
  fresh.addOffer({ ...base, version: 2, supervision: 'staff-2' });
  const both = consentEvidence('V2', 2, fresh);
  assert.ok(both.every((e) => e.status === 'carried'));
  assert.equal(isFullyConfirmed('V2', fresh), true);
});

test('改了时间或交接地点：受影响双方都要重新确认，缺确认则不予放行', async () => {
  const store = await freshStore();
  const v2 = store.offerAt('V1', 2);
  const moved = { ...v2, version: 3, hours: ['10:30', '11:00'] };
  assert.equal(diffOffers(v2, moved).commitmentChanged, true);
  store.addOffer(moved);
  let evaluation = evaluateVisit('V1', store, Date.parse(AT));
  assert.equal(evaluation.clear, false);
  assert.deepEqual(evaluation.blockers, ['consent-complete']);
  assert.deepEqual([...evaluation.awaitingConfirmations].sort(), ['adult-a', 'adult-b']);

  // adult-a 重签后仍缺 adult-b
  store.addConsent({
    visit: 'V1', version: 3, actor: 'adult-a', confirmedAt: AT,
  });
  evaluation = evaluateVisit('V1', store, Date.parse(AT));
  assert.deepEqual(evaluation.awaitingConfirmations, ['adult-b']);
  assert.equal(evaluation.clear, false);
});

test('改为代理交接属于承诺变更，双方重新确认；代理走被代理方那一侧入口', async () => {
  const store = await freshStore();
  // fixtures 里 V1 v2 已是 proxy/agent-b，且只有 adult-a 签了 v2
  const evidence = consentEvidence('V1', 2, store);
  assert.deepEqual(evidence.find((e) => e.actor === 'adult-a').status, 'signed');
  assert.deepEqual(evidence.find((e) => e.actor === 'adult-b').status, 'missing');

  assert.equal(proxySideOf('agent-b', store, 'CV-21'), 'other-side');
  const v2 = store.offerAt('V1', 2);
  assert.equal(entranceFor('agent-b', v2, store), 'S1-inner');
  assert.equal(entranceFor('adult-a', v2, store), 'S1-front');
});

test('指定监督员不覆盖整个时段，或跨家庭重复承诺，都不能发出可到场通知', async () => {
  const store = await freshStore();
  // staff-1 在 R1 只到 11:00；fixture 已存在 v1、v2，新版本用 v3
  const v2 = store.offerAt('V1', 2);
  store.addOffer({ ...v2, version: 3, hours: ['10:30', '11:30'] });
  store.addConsent({ visit: 'V1', version: 3, actor: 'adult-a', confirmedAt: AT });
  store.addConsent({ visit: 'V1', version: 3, actor: 'adult-b', confirmedAt: AT });
  let evaluation = evaluateVisit('V1', store, Date.parse(AT));
  assert.ok(evaluation.blockers.includes('supervisor-available'));
  assert.equal(evaluation.clear, false);

  // 让 V3（不同家庭 CV-22）与 V1 同时段、同监督员，并补齐双方确认 -> 双预订
  store.addConsent({ visit: 'V3', version: 1, actor: 'adult-c', confirmedAt: AT });
  store.addConsent({ visit: 'V3', version: 1, actor: 'adult-d', confirmedAt: AT });
  // v3 是 10:30-11:30，与 V3 09:45-10:30 不重叠（半开区间）；再造完全重叠的 v4
  store.addOffer({ ...v2, version: 4, hours: ['09:45', '10:30'], supervision: 'staff-1' });
  store.addConsent({ visit: 'V1', version: 4, actor: 'adult-a', confirmedAt: AT });
  store.addConsent({ visit: 'V1', version: 4, actor: 'adult-b', confirmedAt: AT });
  evaluation = evaluateVisit('V1', store, Date.parse(AT));
  assert.ok(evaluation.blockers.includes('supervisor-no-double-booking'));
  assert.deepEqual(
    evaluation.checks.find((c) => c.code === 'supervisor-no-double-booking').detail.conflicts,
    ['V3']);
});

test('需要独立签到口的安排，入口或监督员任一失约都不予放行', async () => {
  const store = await freshStore();
  const room = store.room('R1');
  assert.equal(room.separate, true);
  const brokenRoom = { ...room, otherEntrance: room.firstEntrance };
  store.spaces = store.spaces.map((x) => (x.room === 'R1' ? brokenRoom : x));
  const evaluation = evaluateVisit('V1', store, Date.parse(AT));
  assert.ok(evaluation.blockers.includes('separate-entrances'));
});

test('直接交接与 direct 保护通知不相容；代理交接且代理未被点名则可继续', async () => {
  const store = await freshStore();
  store.replaceProtectionFeeds([{
    notice: 'NT1', case: 'CV-21', contactBetween: ['adult-a', 'adult-b'],
    mode: 'direct', receivedAt: '2027-03-20T09:20:00Z',
    effectiveAt: '2027-03-20T09:20:00Z', endsAt: null, state: 'active',
  }]);

  // V2 是 CV-21 的 proxy/agent-b 安排且双方已确认 v1：代理未被点名，相容
  const proxy = evaluateVisit('V2', store, Date.parse('2027-03-20T09:25:00Z'));
  assert.equal(proxy.operative.transferMode, 'proxy');
  assert.equal(proxy.blockers.includes('protection-compatible'), false);

  // 把 V2 改成 direct 新版本并补齐确认：直接交接被通知拦住
  const v1 = store.offerAt('V2', 1);
  store.addOffer({ ...v1, version: 2, transferMode: 'direct', proxy: null });
  store.addConsent({ visit: 'V2', version: 2, actor: 'adult-a', confirmedAt: AT });
  store.addConsent({ visit: 'V2', version: 2, actor: 'adult-b', confirmedAt: AT });
  const direct = evaluateVisit('V2', store, Date.parse('2027-03-20T09:25:00Z'));
  assert.ok(direct.blockers.includes('protection-compatible'));
  assert.equal(
    direct.checks.find((c) => c.code === 'protection-compatible').detail.conflict.reason,
    'direct-contact-forbidden');
});

test('通知对未发生交接即时生效；通知结束后既不恢复同意也不自动放行', async () => {
  const store = await freshStore();
  store.replaceProtectionFeeds([{
    notice: 'NT1', case: 'CV-21', contactBetween: ['adult-a', 'adult-b'],
    mode: 'direct', receivedAt: AT, effectiveAt: AT, endsAt: null, state: 'active',
  }]);
  // 在 V2（proxy）上另建 direct 新版本让保护项真正拦截
  const v1 = store.offerAt('V2', 1);
  store.addOffer({ ...v1, version: 2, transferMode: 'direct', proxy: null });
  store.addConsent({ visit: 'V2', version: 2, actor: 'adult-a', confirmedAt: AT });
  store.addConsent({ visit: 'V2', version: 2, actor: 'adult-b', confirmedAt: AT });
  store.withdrawConsent('V2', 'adult-b', Date.parse(AT));
  let evaluation = evaluateVisit('V2', store, Date.parse(AT));
  assert.ok(evaluation.blockers.includes('protection-compatible'));
  assert.ok(evaluation.blockers.includes('consent-complete'));

  store.endProtectionNotice('NT1', Date.parse('2027-03-21T00:00:00Z'));
  evaluation = evaluateVisit('V2', store, Date.parse('2027-03-21T01:00:00Z'));
  // 通知结束，保护项通过；但被撤回的同意没有恢复
  assert.equal(evaluation.blockers.includes('protection-compatible'), false);
  assert.ok(evaluation.blockers.includes('consent-complete'));
});

test('晚报门条按 occurredAt 解释：通知生效后的直接交接标待核实，不据补录放行', async () => {
  const store = await freshStore();
  store.replaceProtectionFeeds([{
    notice: 'NT1', case: 'CV-21', contactBetween: ['adult-a', 'adult-b'],
    mode: 'direct',
    receivedAt: '2027-03-20T09:20:00Z', effectiveAt: '2027-03-20T09:20:00Z',
    endsAt: null, state: 'active',
  }]);
  store.replaceDoorSlips([{
    slip: 'T2', visit: 'V1', entrance: 'S1-inner', actor: 'adult-b',
    action: 'handoff',
    occurredAt: '2027-03-20T09:21:00Z', receivedAt: '2027-03-20T10:03:00Z',
  }]);

  const slip = store.doorSlips[0];
  const conflict = slipNoticeConflict(slip, store);
  assert.equal(conflict.reason, 'direct-handoff-after-protection-notice');

  const timeline = reconcileTimeline('V1', store);
  const event = timeline.events.find((e) => e.slip === 'T2');
  assert.equal(event.lateReported, true);
  assert.equal(event.protectionConflict.notice, 'NT1');
  assert.equal(timeline.state, 'pending-verification');

  // 同一家庭的下一次会面被 prior-handoff-verified 拦住
  const evaluation = evaluateVisit('V2', store, Date.parse('2027-03-20T09:55:00Z'));
  assert.ok(evaluation.blockers.includes('prior-handoff-verified'));
  assert.deepEqual(evaluation.pendingVerification, ['T2']);

  // 核实相容后才放行
  store.markVerified('T2', 'resolved-compatible', Date.parse('2027-03-20T11:00:00Z'), 'mediator-1');
  const after = evaluateVisit('V2', store, Date.parse('2027-03-20T11:05:00Z'));
  assert.equal(after.blockers.includes('prior-handoff-verified'), false);
});

test('已签到来访人有明确下一步；保护变更后不会自动变成完成', async () => {
  const store = await freshStore();
  store.replaceDoorSlips([{
    slip: 'T1', visit: 'V1', entrance: 'S1-front', actor: 'adult-a',
    action: 'arrived',
    occurredAt: '2027-03-20T09:18:00Z', receivedAt: '2027-03-20T09:18:00Z',
  }]);
  const timeline = reconcileTimeline('V1', store);
  assert.equal(timeline.state, 'waiting');
  const arrived = timeline.events.find((e) => e.slip === 'T1');
  assert.ok(arrived.nextStep.includes('单独等候'));

  store.addSiteAction({
    visit: 'V1', action: 'wait-separated', actor: 'staff-1',
    at: '2027-03-20T09:19:00Z', note: null,
  });
  const after = reconcileTimeline('V1', store);
  assert.ok(after.events.some((e) => e.action === 'wait-separated'));
  assert.notEqual(after.state, 'completed');
});

test('代理本人未被点名时，代理交接门条与 direct 通知相容；点名代理则冲突', async () => {
  const store = await freshStore();
  store.replaceProtectionFeeds([{
    notice: 'NT1', case: 'CV-21', contactBetween: ['adult-a', 'adult-b'],
    mode: 'direct',
    receivedAt: '2027-03-20T09:20:00Z', effectiveAt: '2027-03-20T09:20:00Z',
    endsAt: null, state: 'active',
  }]);
  // V2 是 proxy/agent-b，代理不在通知名单里
  const proxySlip = {
    slip: 'T9', visit: 'V2', entrance: 'S3-right', actor: 'agent-b',
    action: 'handoff',
    occurredAt: '2027-03-20T10:05:00Z', receivedAt: '2027-03-20T11:30:00Z',
  };
  assert.equal(slipNoticeConflict(proxySlip, store), null);

  // 新通知把代理也点名 -> 冲突
  store.addProtectionNotice({
    notice: 'NT3', case: 'CV-21', contactBetween: ['adult-a', 'agent-b'],
    mode: 'direct',
    receivedAt: '2027-03-20T09:30:00Z', effectiveAt: '2027-03-20T09:30:00Z',
    endsAt: null, state: 'active',
  });
  const conflict = slipNoticeConflict(proxySlip, store);
  assert.equal(conflict.reason, 'proxy-covered-by-notice');
});

test('当事人预约视图不泄露对方入口、代理身份或任何对方侧信息', async () => {
  const store = await freshStore();
  const viewA = partyView('V1', 'adult-a', store, Date.parse(AT));
  const json = JSON.stringify(viewA);
  assert.equal(viewA.ownEntrance, 'S1-front');
  assert.ok(!json.includes('S1-inner'));       // 对方入口
  assert.ok(!json.includes('agent-b'));        // 代理是谁
  assert.ok(!json.includes('adult-b'));        // 对方标识
  assert.equal(viewA.stationContact.staff, 'staff-1');
  assert.equal(viewA.transfer.proxyUsed, true); // 只知道是否走代理
  // 取消/受阻原因是中性文案
  for (const reason of viewA.clearance.reasons) {
    assert.ok(!/adult-[ab]|S1-|agent/.test(reason.message));
  }
});
