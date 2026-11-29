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
  return { base, partnerUrl, store, close };
}

async function call(base, method, path, actor, body) {
  const headers = { 'content-type': 'application/json' };
  if (actor) headers['x-actor'] = actor;
  const response = await fetch(base + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: await response.json() };
}

test('健康检查与身份头要求', async () => {
  const h = await harness();
  try {
    const health = await call(h.base, 'GET', '/health');
    assert.equal(health.status, 200);
    const denied = await call(h.base, 'GET', '/staff/board', null);
    assert.equal(denied.status, 401);
    const forbidden = await call(h.base, 'GET', '/staff/board', 'adult-a');
    assert.equal(forbidden.status, 403);
  } finally {
    await h.close();
  }
});

test('调解员登记文书；无确认权的人不能确认提议', async () => {
  const h = await harness();
  try {
    const ok = await call(h.base, 'POST', '/authority', 'mediator-1', {
      case: 'CV-22', record: 'DOC-3', actor: 'agent-d', role: 'proxy',
      scopes: ['handoff'], from: '2027-03-06T00:00:00Z', until: null,
    });
    assert.equal(ok.status, 200);
    assert.ok(h.store.authority.some((x) => x.actor === 'agent-d'));

    // 非调解员登记被拒
    const blocked = await call(h.base, 'POST', '/authority', 'staff-1', {
      case: 'CV-22', record: 'DOC-9', actor: 'x', role: 'proxy',
      scopes: ['handoff'], from: '2027-03-06T00:00:00Z', until: null,
    });
    assert.equal(blocked.status, 403);

    // agent-b 只有 handoff 权限，不能确认（V3 尚无任何确认，先得到权限拒绝）
    const noConsent = await call(h.base, 'POST', '/visits/V3/confirmations', 'agent-b', {});
    assert.equal(noConsent.status, 403);

    // 有权一方对已签过的版本重复确认 -> 冲突
    const dup = await call(h.base, 'POST', '/visits/V2/confirmations', 'adult-a', {});
    assert.equal(dup.status, 409);

    // 有权一方确认未签版本 -> 成功
    const signed = await call(h.base, 'POST', '/visits/V3/confirmations', 'adult-c', {});
    assert.equal(signed.status, 200);
    assert.equal(signed.json.fullyConfirmed, false);
  } finally {
    await h.close();
  }
});

test('新版本登记返回受影响方；监督员单改不要求重新确认', async () => {
  const h = await harness();
  try {
    // V2 只有 v1 且双方已确认
    const moved = await call(h.base, 'POST', '/visits/V2/offer', 'mediator-1', {
      case: 'CV-21', room: 'R3', date: '2027-03-20', hours: ['11:00', '11:45'],
      supervision: 'staff-3', transferMode: 'proxy', proxy: 'agent-b',
    });
    assert.equal(moved.status, 200);
    assert.deepEqual(moved.json.impact.reconfirmationRequired.sort(), ['adult-a', 'adult-b']);
    assert.ok(moved.json.impact.changedFields.includes('hours'));
    assert.equal(moved.json.evidence.every((e) => e.status === 'missing'), true);

    const tweak = await call(h.base, 'POST', '/visits/V2/offer', 'mediator-1', {
      case: 'CV-21', room: 'R3', date: '2027-03-20', hours: ['11:00', '11:45'],
      supervision: 'staff-1', transferMode: 'proxy', proxy: 'agent-b',
    });
    assert.deepEqual(tweak.json.impact.reconfirmationRequired, []);
    assert.equal(tweak.json.impact.supervisorOnly, true);
  } finally {
    await h.close();
  }
});

test('值班员看板按归属分段，显示待确认方与双预订拦截', async () => {
  const h = await harness();
  try {
    // 让 V3（不同家庭 CV-22）与 V1(09:30-10:00) 真正重叠并同监督员，再补齐确认
    const v3moved = await call(h.base, 'POST', '/visits/V3/offer', 'mediator-1', {
      case: 'CV-22', room: 'R2', date: '2027-03-20', hours: ['09:30', '10:15'],
      supervision: 'staff-1', transferMode: 'direct', proxy: null,
    });
    assert.equal(v3moved.status, 200);
    await call(h.base, 'POST', '/visits/V3/confirmations', 'adult-c', { version: 2 });
    await call(h.base, 'POST', '/visits/V3/confirmations', 'adult-d', { version: 2 });
    const board = await call(h.base, 'GET', '/staff/board', 'staff-1');
    assert.equal(board.status, 200);
    const v1 = board.json.segments.find((s) => s.visit === 'V1');
    assert.equal(v1.mine, true);
    assert.ok(Array.isArray(v1.awaitingConfirmations));
    const v3 = board.json.segments.find((s) => s.visit === 'V3');
    assert.ok(
      v3.blockers.includes('supervisor-no-double-booking') ||
      v1.blockers.includes('supervisor-no-double-booking'),
      JSON.stringify([v1.blockers, v3.blockers]));
    // 值班员能看到两侧入口（站内视图）
    assert.ok(v1.entrances.first && v1.entrances.other);
  } finally {
    await h.close();
  }
});

test('同步合作方后，保护通知即时拦住不相容安排，门条进入待核实', async () => {
  const h = await harness();
  try {
    const sync = await call(h.base, 'POST', '/integration/sync', 'staff-1');
    assert.equal(sync.status, 200);
    assert.equal(sync.json.synced['protection-register'], 2);
    assert.equal(sync.json.synced['door-slips'], 4);

    // 在 09:25 评估：V2 是代理交接，与 NT1 相容（但受 V1 待核实交接拦截）
    const v2 = await call(h.base, 'GET',
      '/visits/V2/evaluation?at=2027-03-20T09:25:00Z', 'staff-1');
    assert.equal(v2.status, 200);
    assert.equal(v2.json.operative.transferMode, 'proxy');
    assert.equal(v2.json.blockers.includes('protection-compatible'), false);

    const timeline = await call(h.base, 'GET', '/visits/V1/timeline', 'staff-1');
    assert.equal(timeline.status, 200);
    const t2 = timeline.json.events.find((e) => e.slip === 'T2');
    assert.equal(t2.protectionConflict.notice, 'NT1');
    assert.equal(t2.lateReported, true); // 09:21 发生，10:03 才报送
    assert.equal(timeline.json.state, 'pending-verification');

    // 待核实未结清，V2 不放行
    const blocked = await call(h.base, 'POST', '/visits/V2/evaluation', 'staff-1',
      { at: '2027-03-20T09:55:00Z' });
    assert.ok(blocked.json.blockers.includes('prior-handoff-verified'));

    // 保护变更后直接标记完成被拒
    const noComplete = await call(h.base, 'POST', '/visits/V1/site-actions', 'staff-1',
      { action: 'complete', at: '2027-03-20T09:30:00Z' });
    assert.equal(noComplete.status, 409);

    // 登记单独等候是允许的下一步
    const waiting = await call(h.base, 'POST', '/visits/V1/site-actions', 'staff-1',
      { action: 'wait-separated', at: '2027-03-20T09:22:00Z' });
    assert.equal(waiting.status, 200);
    assert.notEqual(waiting.json.timeline.state, 'completed');

    // 调解员核实后，下一次会面的待核实拦截解除
    const verify = await call(h.base, 'POST', '/door-slips/T2/verification', 'mediator-1',
      { outcome: 'resolved-compatible', at: '2027-03-20T11:00:00Z' });
    assert.equal(verify.status, 200);
    const cleared = await call(h.base, 'POST', '/visits/V2/evaluation', 'staff-1',
      { at: '2027-03-20T11:05:00Z' });
    assert.equal(cleared.json.blockers.includes('prior-handoff-verified'), false);
  } finally {
    await h.close();
  }
});

test('desk 流水逐次读取回执，重复请求返回最后一条', async () => {
  const h = await harness();
  try {
    const first = await call(h.base, 'POST', '/integration/desk-status', 'staff-1',
      { visit: 'V1' });
    assert.equal(first.status, 200);
    assert.deepEqual(first.json.body, { state: 'waiting', slip: 'T3' });
    const second = await call(h.base, 'POST', '/integration/desk-status', 'staff-1',
      { visit: 'V1' });
    assert.deepEqual(second.json.body, { state: 'additional-report', slip: 'T2' });
    const third = await call(h.base, 'POST', '/integration/desk-status', 'staff-1',
      { visit: 'V1' });
    assert.deepEqual(third.json.body, { state: 'additional-report', slip: 'T2' });
  } finally {
    await h.close();
  }
});

test('保护通知提交即时重算；撤回不恢复同意；当事人视图保持隐私隔离', async () => {
  const h = await harness();
  try {
    // 有权联络方（由调解员登记 protection-liaison 权限）可直接提交通知
    const grant = await call(h.base, 'POST', '/authority', 'mediator-1', {
      case: 'CV-22', record: 'DOC-4', actor: 'liaison-c', role: 'liaison',
      scopes: ['protection-liaison'], from: '2027-03-06T00:00:00Z', until: null,
    });
    assert.equal(grant.status, 200);
    const notice = await call(h.base, 'POST', '/protection/notices', 'liaison-c', {
      notice: 'NT9', case: 'CV-22', contactBetween: ['adult-c', 'adult-d'],
      mode: 'direct', effectiveAt: '2027-03-20T09:00:00Z', endsAt: null,
    });
    assert.equal(notice.status, 200);
    const stopped = notice.json.stoppedOrBlocked.find((x) => x.visit === 'V3');
    assert.ok(stopped.blockers.includes('protection-compatible'));

    // 无联络权限的当事人不能提交通知
    const denied = await call(h.base, 'POST', '/protection/notices', 'adult-c', {
      notice: 'NT10', case: 'CV-22', contactBetween: ['adult-c', 'adult-d'],
      mode: 'direct', effectiveAt: '2027-03-20T09:00:00Z', endsAt: null,
    });
    assert.equal(denied.status, 403);

    const end = await call(h.base, 'POST', '/protection/notices/NT9/end', 'mediator-1',
      { at: '2027-03-21T00:00:00Z' });
    assert.equal(end.status, 200);

    // adult-c 的预约视图看不到 adult-d、对方入口或住址字段
    const view = await call(h.base, 'GET',
      '/visits/V3/appointment?at=2027-03-20T08:00:00Z', 'adult-c');
    assert.equal(view.status, 200);
    const serialized = JSON.stringify(view.json);
    assert.ok(!serialized.includes('adult-d'));
    assert.ok(view.json.ownEntrance);
  } finally {
    await h.close();
  }
});

test('调解员延续安排：新时段需重新确认，来源经过可回溯', async () => {
  const h = await harness();
  try {
    const cont = await call(h.base, 'POST', '/visits/V2/continuation', 'mediator-1', {
      date: '2027-03-27', hours: ['10:00', '10:45'],
    });
    assert.equal(cont.status, 200);
    assert.match(cont.json.created, /^V2-N1$/);
    const evalNew = await call(h.base, 'POST', `/visits/${cont.json.created}/evaluation`,
      'staff-1', { at: '2027-03-21T00:00:00Z' });
    assert.deepEqual(evalNew.json.awaitingConfirmations.sort(), ['adult-a', 'adult-b']);

    const history = await call(h.base, 'GET', '/visits/V2/timeline', 'staff-1');
    assert.equal(history.status, 200);
  } finally {
    await h.close();
  }
});
