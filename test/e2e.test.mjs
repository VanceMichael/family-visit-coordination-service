import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createPartner } from '../src/partner.mjs';
import { Store } from '../src/store.mjs';
import { createApp } from '../src/server.mjs';

const fixturesDir = new URL('../fixtures/', import.meta.url);

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function harness() {
  const partner = await createPartner();
  const partnerUrl = await listen(partner);
  const store = await Store.load(fixturesDir);
  const app = createApp(store, { partnerBaseUrl: partnerUrl });
  const base = await listen(app);
  const close = () => {
    app.closeAllConnections();
    partner.closeAllConnections();
    return Promise.all([
      new Promise((r) => app.close(r)),
      new Promise((r) => partner.close(r)),
    ]);
  };
  return { base, store, close };
}

async function call(base, method, path, actor, body) {
  const headers = { 'content-type': 'application/json' };
  if (actor) headers['x-actor'] = actor;
  const response = await fetch(base + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: await response.json() };
}

test('端到端：全新安排从登记到双方确认，再到可到场通知', async () => {
  const h = await harness();
  try {
    // 调解员登记一个全新候选时段（V2 只有 v1，这里用新探视号 V9）
    const offer = await call(h.base, 'POST', '/visits/V9/offer', 'mediator-1', {
      case: 'CV-21', room: 'R1', date: '2027-04-03', hours: ['09:30', '10:00'],
      supervision: 'staff-1', transferMode: 'proxy', proxy: 'agent-b',
    });
    assert.equal(offer.status, 200);
    assert.equal(offer.json.offer.version, 1);

    // 双方分别确认
    const a = await call(h.base, 'POST', '/visits/V9/confirmations', 'adult-a', {});
    assert.equal(a.status, 200);
    assert.equal(a.json.fullyConfirmed, false);
    const b = await call(h.base, 'POST', '/visits/V9/confirmations', 'adult-b', {});
    assert.equal(b.json.fullyConfirmed, true);

    // 工作人员看到可以办理
    const evaluation = await call(h.base, 'GET',
      '/visits/V9/evaluation?at=2027-04-03T09:00:00Z', 'staff-1');
    assert.equal(evaluation.json.clear, true);
    assert.deepEqual(evaluation.json.blockers, []);

    // 各方只看到自己的入口与站方联系人
    const viewA = await call(h.base, 'GET',
      '/visits/V9/appointment?at=2027-04-03T09:00:00Z', 'adult-a');
    assert.equal(viewA.json.ownEntrance, 'S1-front');
    assert.equal(viewA.json.stationContact.staff, 'staff-1');
    assert.equal(viewA.json.clearance.canAttend, true);

    const viewB = await call(h.base, 'GET',
      '/visits/V9/appointment?at=2027-04-03T09:00:00Z', 'adult-b');
    assert.equal(viewB.json.ownEntrance, 'S1-inner');
    // 两个视图都不得包含对方的入口标识
    assert.ok(!JSON.stringify(viewA.json).includes(viewB.json.ownEntrance));
    assert.ok(!JSON.stringify(viewB.json).includes(viewA.json.ownEntrance));
  } finally {
    await h.close();
  }
});

test('端到端：保护通知即时停掉不相容见面，代理方案可继续，撤回不恢复原状', async () => {
  const h = await harness();
  try {
    // 用双方已确认的 V2（proxy/agent-b）作为基线
    const before = await call(h.base, 'GET',
      '/visits/V2/evaluation?at=2027-03-20T09:00:00Z', 'staff-1');
    assert.equal(before.json.clear, true);

    // 提交一个把代理也点名的强通知：代理方案同样被停
    const strong = await call(h.base, 'POST', '/protection/notices', 'mediator-1', {
      notice: 'NT8', case: 'CV-21',
      contactBetween: ['adult-a', 'adult-b', 'agent-b'],
      mode: 'direct', effectiveAt: '2027-03-20T09:10:00Z', endsAt: null,
    });
    assert.equal(strong.status, 200);
    const blocked = await call(h.base, 'GET',
      '/visits/V2/evaluation?at=2027-03-20T09:30:00Z', 'staff-1');
    assert.ok(blocked.json.blockers.includes('protection-compatible'));
    assert.deepEqual(blocked.json.activeNotices, ['NT8']);

    // 当事人视图只看到中性受阻原因，看不到通知点名了谁
    const view = await call(h.base, 'GET',
      '/visits/V2/appointment?at=2027-03-20T09:30:00Z', 'adult-a');
    assert.equal(view.json.clearance.canAttend, false);
    assert.ok(!JSON.stringify(view.json).includes('agent-b'));

    // 撤回通知
    const end = await call(h.base, 'POST', '/protection/notices/NT8/end', 'mediator-1',
      { at: '2027-03-20T12:00:00Z' });
    assert.equal(end.status, 200);
    const after = await call(h.base, 'GET',
      '/visits/V2/evaluation?at=2027-03-20T13:00:00Z', 'staff-1');
    assert.equal(after.json.blockers.includes('protection-compatible'), false);
  } finally {
    await h.close();
  }
});

test('端到端：签到后的现场接续只能走明确下一步，不能直接完成', async () => {
  const h = await harness();
  try {
    await call(h.base, 'POST', '/integration/sync', 'staff-1');

    // 已在另一端签到的来访人（T1 adult-a arrived）
    let timeline = await call(h.base, 'GET', '/visits/V1/timeline', 'staff-1');
    assert.equal(timeline.json.state, 'pending-verification'); // T2 不相容交接
    const arrived = timeline.json.events.find((e) => e.slip === 'T1');
    assert.ok(arrived.nextStep);

    // 登记取消：会面进入 cancelled，之后不能再登记动作
    const cancel = await call(h.base, 'POST', '/visits/V1/site-actions', 'staff-1',
      { action: 'cancel', at: '2027-03-20T09:25:00Z', note: '保护通知后取消' });
    assert.equal(cancel.status, 200);
    timeline = await call(h.base, 'GET', '/visits/V1/timeline', 'staff-1');
    assert.equal(timeline.json.state, 'cancelled');

    const again = await call(h.base, 'POST', '/visits/V1/site-actions', 'staff-1',
      { action: 'proxy-pickup', at: '2027-03-20T09:26:00Z' });
    assert.equal(again.status, 409);
  } finally {
    await h.close();
  }
});

test('端到端：调解员延续安排，新会面继承同案配置但必须重新确认', async () => {
  const h = await harness();
  try {
    const cont = await call(h.base, 'POST', '/visits/V2/continuation', 'mediator-1', {
      date: '2027-03-27', hours: ['10:00', '10:45'],
    });
    assert.equal(cont.status, 200);
    const nextVisit = cont.json.created;
    assert.equal(cont.json.offer.transferMode, 'proxy');
    assert.equal(cont.json.offer.proxy, 'agent-b');

    // 新安排尚未确认，不可到场
    const pending = await call(h.base, 'GET',
      `/visits/${nextVisit}/evaluation?at=2027-03-21T00:00:00Z`, 'staff-1');
    assert.equal(pending.status, 200);
    assert.ok(pending.json.blockers.includes('consent-complete'));

    // 双方确认后才放行
    await call(h.base, 'POST', `/visits/${nextVisit}/confirmations`, 'adult-a', {});
    await call(h.base, 'POST', `/visits/${nextVisit}/confirmations`, 'adult-b', {});
    const cleared = await call(h.base, 'GET',
      `/visits/${nextVisit}/evaluation?at=2027-03-27T09:00:00Z`, 'staff-1');
    assert.equal(cleared.json.clear, true);

    // 来源会面的真实经过仍可回溯
    const history = await call(h.base, 'GET', '/visits/V2/timeline', 'staff-1');
    assert.equal(history.status, 200);
  } finally {
    await h.close();
  }
});

test('端到端：取消原因等记录不会向对方暴露保护方入口或联系方式', async () => {
  const h = await harness();
  try {
    await call(h.base, 'POST', '/integration/sync', 'staff-1');
    await call(h.base, 'POST', '/visits/V1/site-actions', 'staff-1',
      { action: 'cancel', at: '2027-03-20T09:25:00Z', note: '按现行保护安排取消' });

    const viewA = await call(h.base, 'GET',
      '/visits/V1/appointment?at=2027-03-20T09:30:00Z', 'adult-a');
    const viewB = await call(h.base, 'GET',
      '/visits/V1/appointment?at=2027-03-20T09:30:00Z', 'adult-b');
    // 两侧视图都只含自己的入口，互不可推断
    assert.ok(!JSON.stringify(viewA.json).includes('S1-inner'));
    assert.ok(!JSON.stringify(viewB.json).includes('S1-front'));
    // 工作人员侧才看得到两侧入口
    const board = await call(h.base, 'GET', '/staff/board', 'staff-1');
    const v1 = board.json.segments.find((s) => s.visit === 'V1');
    assert.equal(v1.entrances.first, 'S1-front');
    assert.equal(v1.entrances.other, 'S1-inner');
  } finally {
    await h.close();
  }
});
