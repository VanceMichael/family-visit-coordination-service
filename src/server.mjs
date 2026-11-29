// 调解站 HTTP 服务。只用 Node 标准库；身份以 x-actor 表示（合成环境）。
import { createServer } from 'node:http';
import {
  consentEvidence, continueVisit, diffOffers, evaluateVisit, isFullyConfirmed,
  partyView, reconcileTimeline, staffBoard,
} from './domain.mjs';
import { deskStatus, pullAndStore } from './partner-client.mjs';
import { parseInstant } from './time.mjs';

const MAX_BODY = 16_384;
const MEDIATOR_IDS = new Set(['mediator-1']);

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  let bytes = '';
  for await (const chunk of request) {
    bytes += chunk;
    if (Buffer.byteLength(bytes) > MAX_BODY) {
      throw Object.assign(new Error('请求超过 16 KiB'), { code: 'BAD_REQUEST' });
    }
  }
  if (!bytes) return {};
  return JSON.parse(bytes);
}

const errorStatus = (code) => ({
  BAD_REQUEST: 400,
  BAD_TIME: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UPSTREAM_ERROR: 502,
  UPSTREAM_BAD_SHAPE: 502,
}[code] ?? 500);

export function createApp(store, options = {}) {
  const mediatorIds = options.mediatorIds ?? MEDIATOR_IDS;
  const partnerBaseUrl = options.partnerBaseUrl ?? null;

  function actorOf(request) {
    const actor = request.headers['x-actor'];
    if (typeof actor !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(actor)) {
      throw Object.assign(new Error('缺少合法的 x-actor 身份头'), { code: 'UNAUTHORIZED' });
    }
    return actor;
  }
  const requireMediator = (request) => {
    const actor = actorOf(request);
    if (!mediatorIds.has(actor)) {
      throw Object.assign(new Error('该操作仅调解员可办'), { code: 'FORBIDDEN' });
    }
    return actor;
  };
  const requireStaff = (request) => {
    const actor = actorOf(request);
    const isSupervisor = store.spaces.some((room) =>
      room.supervisors.some(([staff]) => staff === actor));
    if (!isSupervisor && !mediatorIds.has(actor)) {
      throw Object.assign(new Error('该操作仅站方人员可办'), { code: 'FORBIDDEN' });
    }
    return actor;
  };
  const nowMs = (body, url = null) => {
    const queryAt = url?.searchParams.get('at');
    const value = body.at ?? queryAt;
    return value ? parseInstant(value, 'at') : Date.now();
  };

  function assertCase(caseId) {
    if (!store.authority.some((x) => x['case'] === caseId)) {
      throw Object.assign(new Error(`找不到案件 ${caseId}`), { code: 'NOT_FOUND' });
    }
  }

  const handlers = {
    'GET /health': () => ({ status: 'ok', service: 'family-mediation-station' }),

    // 调解员：登记生效文书的授权范围与有权确认的人
    'POST /authority': async (request, body) => {
      requireMediator(request);
      const required = ['case', 'record', 'actor', 'role', 'scopes', 'from'];
      for (const field of required) {
        if (body[field] === undefined) {
          throw Object.assign(new Error(`缺少字段 ${field}`), { code: 'BAD_REQUEST' });
        }
      }
      if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
        throw Object.assign(new Error('scopes 必须是非空数组'), { code: 'BAD_REQUEST' });
      }
      const allowedScopes = new Set([
        'propose', 'consent', 'check-in', 'handoff', 'protection-liaison',
      ]);
      const unknown = body.scopes.filter((s) => !allowedScopes.has(s));
      if (unknown.length > 0) {
        throw Object.assign(new Error(`未知授权范围：${unknown.join(', ')}`), { code: 'BAD_REQUEST' });
      }
      parseInstant(body.from, 'from');
      if (body.until !== undefined && body.until !== null) parseInstant(body.until, 'until');
      const record = {
        case: body['case'], record: body.record, actor: body.actor, role: body.role,
        scopes: body.scopes, from: body.from, until: body.until ?? null,
      };
      return store.addAuthority(record);
    },

    // 调解员：登记候选时段的新版本（见面/接送/监督方式一次说清）
    'POST /visits/:visit/offer': async (request, body, params) => {
      requireMediator(request);
      const visitId = params.visit;
      const caseId = body['case'];
      assertCase(caseId);
      for (const field of ['room', 'date', 'hours', 'supervision', 'transferMode']) {
        if (body[field] === undefined) {
          throw Object.assign(new Error(`缺少字段 ${field}`), { code: 'BAD_REQUEST' });
        }
      }
      if (!Array.isArray(body.hours) || body.hours.length !== 2) {
        throw Object.assign(new Error('hours 必须是 [开始, 结束]'), { code: 'BAD_REQUEST' });
      }
      if (!['direct', 'proxy'].includes(body.transferMode)) {
        throw Object.assign(new Error('transferMode 只能是 direct 或 proxy'), { code: 'BAD_REQUEST' });
      }
      if (body.transferMode === 'proxy' && !body.proxy) {
        throw Object.assign(new Error('代理交接必须指定 proxy'), { code: 'BAD_REQUEST' });
      }
      if (!store.room(body.room)) {
        throw Object.assign(new Error(`场地里没有会面室 ${body.room}`), { code: 'BAD_REQUEST' });
      }
      const previous = store.latestVersion(visitId);
      const version = previous ? previous.version + 1 : 1;
      const offer = {
        visit: visitId, case: caseId, version, room: body.room, date: body.date,
        hours: body.hours, supervision: body.supervision,
        transferMode: body.transferMode, proxy: body.transferMode === 'proxy' ? body.proxy : null,
      };
      store.addOffer(offer);
      const impact = previous ? {
        previousVersion: previous.version,
        ...diffOffers(previous, offer),
        // 受影响方需重新确认；监督员单改则原确认延续
        reconfirmationRequired: previous && diffOffers(previous, offer).commitmentChanged
          ? [...store.partiesOf(caseId).keys()]
          : [],
      } : { previousVersion: null, reconfirmationRequired: [] };
      return { offer, impact,
        evidence: consentEvidence(visitId, version, store) };
    },

    // 各方分别确认某一提议版本（确认只对签过的版本有证据效力）
    'POST /visits/:visit/confirmations': async (request, body, params) => {
      const actor = actorOf(request);
      const visitId = params.visit;
      const offer = store.latestVersion(visitId);
      if (!offer) throw Object.assign(new Error('找不到该探视安排'), { code: 'NOT_FOUND' });
      const version = body.version ?? offer.version;
      const target = store.offerAt(visitId, version);
      if (!target) throw Object.assign(new Error('该提议版本不存在'), { code: 'NOT_FOUND' });
      // 没有显式时刻时，以安排当日为参照（合成资料的授权时间与安排同日）
      const at = body.at ? parseInstant(body.at, 'at')
        : Date.parse(`${target.date}T${target.hours[0]}:00Z`);
      const consent = store.addConsent({
        visit: visitId, version, actor,
        confirmedAt: new Date(at).toISOString(),
      });
      return {
        consent,
        evidence: consentEvidence(visitId, store.latestVersion(visitId).version, store),
        fullyConfirmed: isFullyConfirmed(visitId, store),
      };
    },

    // 撤回确认：不恢复任何东西，房间占用与他人确认保留
    'POST /visits/:visit/withdrawal': async (request, body, params) => {
      const actor = actorOf(request);
      const at = nowMs(body);
      const withdrawn = store.withdrawConsent(params.visit, actor, at);
      return {
        withdrawn,
        note: '撤回只移除本人确认；已占用会面室和他人确认不受影响。',
        evaluation: evaluateVisit(params.visit, store, at),
      };
    },

    // 各方自己可见的预约信息（看不到对方入口/住址/联系方式）
    'GET /visits/:visit/appointment': async (request, body, params, url) => {
      const actor = actorOf(request);
      const at = url.searchParams.get('at');
      return partyView(params.visit, actor, store, at ? parseInstant(at, 'at') : null);
    },

    // 值班员视图
    'GET /staff/board': async (request, body, params, url) => {
      const viewer = requireStaff(request);
      const at = url.searchParams.get('at');
      const board = staffBoard(viewer, store, at ? parseInstant(at, 'at') : null);
      return { viewer, segments: board };
    },

    // 单个安排的放行判定
    'GET /visits/:visit/evaluation': async (request, body, params, url) => {
      requireStaff(request);
      return evaluateVisit(params.visit, store, nowMs(body, url));
    },

    'POST /visits/:visit/evaluation': async (request, body, params) => {
      requireStaff(request);
      return evaluateVisit(params.visit, store, nowMs(body));
    },

    // 保护通知：有权联络方/调解员提交，范围可限定人、时段、接触方式
    'POST /protection/notices': async (request, body) => {
      const actor = actorOf(request);
      const isLiaison = store.authority.some((x) => x.actor === actor && x.scopes.includes('protection-liaison'));
      if (!isLiaison && !mediatorIds.has(actor)) {
        throw Object.assign(new Error('只有有权联络方或调解员可以提交保护通知'), { code: 'FORBIDDEN' });
      }
      for (const field of ['notice', 'case', 'contactBetween', 'mode', 'effectiveAt']) {
        if (body[field] === undefined) {
          throw Object.assign(new Error(`缺少字段 ${field}`), { code: 'BAD_REQUEST' });
        }
      }
      assertCase(body['case']);
      if (!Array.isArray(body.contactBetween) || body.contactBetween.length === 0) {
        throw Object.assign(new Error('contactBetween 必须非空'), { code: 'BAD_REQUEST' });
      }
      const at = parseInstant(body.effectiveAt, 'effectiveAt');
      const notice = {
        notice: body.notice, case: body['case'], contactBetween: body.contactBetween,
        mode: body.mode,
        receivedAt: body.receivedAt ? new Date(parseInstant(body.receivedAt, 'receivedAt')).toISOString()
          : new Date().toISOString(),
        effectiveAt: new Date(at).toISOString(),
        endsAt: body.endsAt == null ? null : new Date(parseInstant(body.endsAt, 'endsAt')).toISOString(),
        state: 'active',
      };
      store.addProtectionNotice(notice);
      // 对未发生的交接即时生效：重新计算所有安排的放行状态
      const affected = store.visits()
        .map((id) => evaluateVisit(id, store, at))
        .filter((e) => !e.clear)
        .map((e) => ({ visit: e.visit, blockers: e.blockers }));
      return { notice, stoppedOrBlocked: affected };
    },

    'POST /protection/notices/:notice/end': async (request, body, params) => {
      actorOf(request);
      const at = nowMs(body);
      const ended = store.endProtectionNotice(params.notice, at);
      return {
        notice: ended,
        note: '撤回不恢复已取消的同意，也不保留或恢复已占用的会面室。',
      };
    },

    // 现场人员登记下一步：单独等候 / 批准代理接回 / 取消
    'POST /visits/:visit/site-actions': async (request, body, params) => {
      const actor = requireStaff(request);
      const visitId = params.visit;
      const allowed = ['wait-separated', 'proxy-pickup', 'cancel', 'complete'];
      if (!allowed.includes(body.action)) {
        throw Object.assign(new Error(`现场动作只能是 ${allowed.join('/')}`), { code: 'BAD_REQUEST' });
      }
      const at = nowMs(body);
      const timeline = reconcileTimeline(visitId, store);
      if (timeline.state === 'cancelled' || timeline.state === 'completed') {
        throw Object.assign(new Error(`会面已是 ${timeline.state} 状态，不能再登记现场动作`), { code: 'CONFLICT' });
      }
      // 保护变更后不能直接把会面标成完成
      if (body.action === 'complete') {
        const hasIncompatible = timeline.events.some((e) =>
          e.kind === 'door-slip' && e.protectionConflict &&
          (!e.verification || e.verification.outcome !== 'resolved-compatible'));
        if (hasIncompatible) {
          throw Object.assign(
            new Error('存在保护通知后的不相容交接，必须先核实，不能直接标记完成'),
            { code: 'CONFLICT' });
        }
      }
      const entry = {
        visit: visitId, action: body.action, actor,
        at: new Date(at).toISOString(), note: body.note ?? null,
      };
      store.addSiteAction(entry);
      return { entry, timeline: reconcileTimeline(visitId, store) };
    },

    // 补录门条：按实际发生时间解释历史
    'POST /door-slips': async (request, body) => {
      requireStaff(request);
      for (const field of ['slip', 'visit', 'entrance', 'actor', 'action', 'occurredAt']) {
        if (body[field] === undefined) {
          throw Object.assign(new Error(`缺少字段 ${field}`), { code: 'BAD_REQUEST' });
        }
      }
      const occurredAt = parseInstant(body.occurredAt, 'occurredAt');
      const receivedAt = body.receivedAt ? parseInstant(body.receivedAt, 'receivedAt') : Date.now();
      if (receivedAt < occurredAt) {
        throw Object.assign(new Error('报送时间不能早于实际发生时间'), { code: 'BAD_REQUEST' });
      }
      const slip = {
        slip: body.slip, visit: body.visit, entrance: body.entrance, actor: body.actor,
        action: body.action,
        occurredAt: new Date(occurredAt).toISOString(),
        receivedAt: new Date(receivedAt).toISOString(),
      };
      store.addDoorSlip(slip);
      return {
        slip,
        // 保护通知生效后的不相容交接直接标待核实，不因补录而洗白
        timeline: reconcileTimeline(slip.visit, store),
      };
    },

    // 调解员对不相容交接给核实结论
    'POST /door-slips/:slip/verification': async (request, body, params) => {
      requireMediator(request);
      const outcomes = ['resolved-compatible', 'confirmed-incompatible'];
      if (!outcomes.includes(body.outcome)) {
        throw Object.assign(new Error(`结论只能是 ${outcomes.join('/')}`), { code: 'BAD_REQUEST' });
      }
      const slip = store.doorSlips.find((s) => s.slip === params.slip);
      if (!slip) throw Object.assign(new Error('找不到该门条'), { code: 'NOT_FOUND' });
      store.markVerified(params.slip, body.outcome, nowMs(body), actorOf(request));
      return { slip: params.slip, verification: store.verificationOf(params.slip),
        timeline: reconcileTimeline(slip.visit, store) };
    },

    // 真实交接或中止经过
    'GET /visits/:visit/timeline': async (request, body, params) => {
      requireStaff(request);
      return reconcileTimeline(params.visit, store);
    },

    // 调解员延续同一安排的下一次合法办理
    'POST /visits/:visit/continuation': async (request, body, params) => {
      requireMediator(request);
      if (!body.date || !Array.isArray(body.hours) || body.hours.length !== 2) {
        throw Object.assign(new Error('需要 date 和 hours:[开始,结束]'), { code: 'BAD_REQUEST' });
      }
      return continueVisit(params.visit, body.date, body.hours, store);
    },

    // 接入合作方：拉取保护登记与门条源记录
    'POST /integration/sync': async (request) => {
      requireStaff(request);
      if (!partnerBaseUrl) {
        throw Object.assign(new Error('未配置合作方地址'), { code: 'NOT_FOUND' });
      }
      const feeds = await pullAndStore(store, partnerBaseUrl);
      return {
        synced: Object.fromEntries(
          Object.entries(feeds).map(([source, records]) => [source, records.length])),
      };
    },

    // 现场问询合作方 desk 流水，逐次读取回执
    'POST /integration/desk-status': async (request, body) => {
      requireStaff(request);
      if (!partnerBaseUrl) {
        throw Object.assign(new Error('未配置合作方地址'), { code: 'NOT_FOUND' });
      }
      if (!body.visit) throw Object.assign(new Error('缺少 visit'), { code: 'BAD_REQUEST' });
      const reply = await deskStatus(partnerBaseUrl, body.visit, body.extra ?? {});
      store.addDeskReply({
        source: 'desk', op: 'status', ref: body.visit,
        http: reply.http, body: reply.body, at: new Date().toISOString(),
      });
      return reply;
    },
  };

  const routes = Object.keys(handlers).map((key) => {
    const [method, pattern] = key.split(' ');
    const names = [];
    const regex = new RegExp(`^${pattern.replace(/:([a-z]+)/g, (_, name) => {
      names.push(name);
      return '([A-Za-z0-9][A-Za-z0-9-]*)';
    })}$`);
    return { method, regex, names, handler: handlers[key] };
  });

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const { pathname } = url;
      const body = ['POST', 'PUT', 'PATCH'].includes(request.method) ? await readJson(request) : {};
      for (const route of routes) {
        if (route.method !== request.method) continue;
        const match = route.regex.exec(pathname);
        if (!match) continue;
        const params = Object.fromEntries(route.names.map((n, i) => [n, match[i + 1]]));
        const result = await route.handler(request, body, params, url);
        return send(response, 200, result);
      }
      return send(response, 404, { error: '找不到此入口' });
    } catch (error) {
      const status = errorStatus(error.code);
      return send(response, status, { error: error.message, code: error.code ?? 'INTERNAL' });
    }
  });
}
