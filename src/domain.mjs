// 纯业务判定。不直接碰 HTTP；输入仓储与时刻，输出判定依据。
import { iso, overlaps, parseInstant, slotRange } from './time.mjs';

// 合成数据里代理以代理对象的尾字母对应其服务的一方（agent-b -> adult-b）。
// 交接时代理走被代理方那一侧的入口。
export function proxySideOf(actor, store, caseId) {
  const parties = store.partiesOf(caseId);
  const suffix = actor.split('-').at(-1);
  for (const [partyActor, role] of parties) {
    if (partyActor.endsWith(`-${suffix}`)) return role;
  }
  return null;
}

export function sideOfActor(actor, store, caseId) {
  const parties = store.partiesOf(caseId);
  if (parties.has(actor)) return parties.get(actor);
  return proxySideOf(actor, store, caseId);
}

export function entranceFor(actor, offer, store) {
  const room = store.room(offer.room);
  if (!room) return null;
  const side = sideOfActor(actor, store, offer['case']);
  if (side === 'first-side') return room.firstEntrance;
  if (side === 'other-side') return room.otherEntrance;
  return null;
}

// ---- 版本差异与确认效力 -------------------------------------------------

const COMMITMENT_FIELDS = ['date', 'hours', 'room', 'transferMode', 'proxy'];

export function diffOffers(prev, next) {
  const changedFields = [];
  for (const field of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (field === 'version') continue;
    const a = JSON.stringify(prev[field] ?? null);
    const b = JSON.stringify(next[field] ?? null);
    if (a !== b) changedFields.push(field);
  }
  const commitmentChanged = changedFields.some((f) => COMMITMENT_FIELDS.includes(f));
  const supervisorOnly = changedFields.length > 0 && changedFields.every((f) => f === 'supervision');
  return { changedFields, commitmentChanged, supervisorOnly };
}

// 只改监督员姓名、面谈承诺未变：双方继续履行原约定，旧确认仍有证据效力。
// 改动时间/交接地点/由谁接送：受影响方必须对新版本重新确认。
export function affectedActors(prev, next, store) {
  const diff = diffOffers(prev, next);
  if (!diff.commitmentChanged) return [];
  return [...store.partiesOf(next['case']).keys()];
}

function requiredConsentActors(store, caseId) {
  return [...store.partiesOf(caseId).entries()]
    .filter(([actor]) => store.authority.some((x) =>
      x['case'] === caseId && x.actor === actor && x.scopes.includes('consent')))
    .map(([actor, role]) => ({ actor, role }));
}

// 每个必需确认方在指定版本上的证据状态：
// signed=本人签过此版本；carried=仅监督员变更，旧版本确认延续；missing=需重新确认。
export function consentEvidence(visitId, version, store) {
  const versions = store.versionsOf(visitId);
  const current = versions.find((v) => v.version === version);
  if (!current) return [];
  const required = requiredConsentActors(store, current['case']);
  return required.map(({ actor, role }) => {
    const direct = store.findConsent(visitId, version, actor);
    if (direct) {
      return {
        actor, role, status: 'signed', version,
        confirmedAt: direct.confirmedAt,
      };
    }
    // 沿版本链倒查：从当前版本到本人签过的版本之间，所有差异都只能是监督员变更。
    const chain = versions.filter((v) => v.version < version).sort((a, b) => b.version - a.version);
    let carriedFrom = null;
    let pivot = current;
    for (const older of chain) {
      const diff = diffOffers(older, pivot);
      if (diff.commitmentChanged) break;
      const signed = store.findConsent(visitId, older.version, actor);
      if (signed) {
        carriedFrom = signed;
        break;
      }
      pivot = older;
    }
    if (carriedFrom) {
      return {
        actor, role, status: 'carried', version: carriedFrom.version,
        confirmedAt: carriedFrom.confirmedAt,
      };
    }
    return { actor, role, status: 'missing', version: null, confirmedAt: null };
  });
}

export function isFullyConfirmed(visitId, store) {
  const operative = store.latestVersion(visitId);
  if (!operative) return false;
  const evidence = consentEvidence(visitId, operative.version, store);
  return evidence.length > 0 && evidence.every((x) => x.status !== 'missing');
}

// ---- 保护通知 -----------------------------------------------------------

export function activeNotices(caseId, atMs, store) {
  return store.protectionNotices.filter((n) => {
    if (n['case'] !== caseId || n.state !== 'active') return false;
    const start = parseInstant(n.effectiveAt, 'effectiveAt');
    if (atMs < start) return false;
    if (n.endsAt !== null && atMs >= parseInstant(n.endsAt, 'endsAt')) return false;
    return true;
  });
}

function noticesOverlappingSlot(offer, atMs, store) {
  const { start, end } = slotRange(offer);
  return activeNotices(offer['case'], atMs, store).filter((n) => {
    const nStart = parseInstant(n.effectiveAt, 'effectiveAt');
    const nEnd = n.endsAt === null ? Infinity : parseInstant(n.endsAt, 'endsAt');
    return overlaps(start, end, nStart, nEnd);
  });
}

// 通知与某一版安排是否相容。direct 通知禁止指定人之间的直接接触；
// 代理交接只要代理不在通知指定的人之间，且文书授权仍有效，就可以继续。
export function offerNoticeConflict(offer, notices, store, atMs) {
  for (const notice of notices) {
    const targets = notice.contactBetween;
    if (notice.mode === 'direct') {
      const parties = [...store.partiesOf(offer['case']).keys()];
      if (offer.transferMode === 'direct') {
        // 双方直接交接，而通知点名的正是本案双方
        if (parties.every((p) => targets.includes(p))) {
          return { notice, reason: 'direct-contact-forbidden' };
        }
      } else if (targets.includes(offer.proxy)) {
        return { notice, reason: 'proxy-covered-by-notice' };
      } else if (!store.hasScope(offer['case'], offer.proxy, 'handoff', atMs)) {
        return { notice, reason: 'proxy-authorization-lapsed' };
      }
    } else {
      return { notice, reason: `notice-mode-${notice.mode}` };
    }
  }
  return null;
}

// 门条层面的相容性：在通知生效后发生的、被点名双方之间的直接交接不相容。
// 到达、单独等候、取消不是接触行为，不受限；代理交接只在代理本人被点名时冲突。
export function slipNoticeConflict(slip, store) {
  const at = parseInstant(slip.occurredAt, 'occurredAt');
  if (slip.action !== 'handoff') return null;
  const visitOffer = store.latestVersion(slip.visit);
  if (!visitOffer) return null;
  for (const notice of activeNotices(visitOffer['case'], at, store)) {
    if (notice.mode !== 'direct') return { notice, at, reason: `notice-mode-${notice.mode}` };
    if (!notice.contactBetween.includes(slip.actor)) continue;
    // 被点名的若是当事人本人：双方直接接触即冲突（无论登记的交接方式）
    const isParty = store.partiesOf(visitOffer['case']).has(slip.actor);
    if (isParty) {
      const counterparty = [...store.partiesOf(visitOffer['case']).keys()]
        .find((actor) => actor !== slip.actor);
      if (counterparty && notice.contactBetween.includes(counterparty)) {
        return { notice, at, reason: 'direct-handoff-after-protection-notice' };
      }
      continue;
    }
    // 代理交接：代理本人被点名才冲突；未被点名时双方不见面
    if (visitOffer.transferMode === 'proxy' &&
        notice.contactBetween.includes(visitOffer.proxy)) {
      return { notice, at, reason: 'proxy-covered-by-notice' };
    }
  }
  return null;
}

// ---- 场地与监督员 -------------------------------------------------------

function hhmmToMs(date, hhmm) {
  return Date.parse(`${date}T${hhmm}:00Z`);
}

function supervisorCovers(roomEntry, offer) {
  const [staff, startHm, endHm] = roomEntry;
  if (staff !== offer.supervision) return false;
  const [wantStart, wantEnd] = offer.hours;
  return hhmmToMs(offer.date, startHm) <= hhmmToMs(offer.date, wantStart) &&
    hhmmToMs(offer.date, endHm) >= hhmmToMs(offer.date, wantEnd);
}

function otherConfirmedVisits(visitId, store) {
  return store.visits()
    .filter((id) => id !== visitId)
    .filter((id) => isFullyConfirmed(id, store))
    .map((id) => store.latestVersion(id));
}

// 与不同家庭重叠的时段，监督员不能重复承诺；同一会面室也不能重复占用。
function doubleBookings(offer, store) {
  const { start, end } = slotRange(offer);
  const supervisorConflicts = [];
  const roomConflicts = [];
  for (const other of otherConfirmedVisits(offer.visit, store)) {
    if (other.date !== offer.date) continue;
    const otherRange = slotRange(other);
    if (!overlaps(start, end, otherRange.start, otherRange.end)) continue;
    if (other.supervision === offer.supervision) {
      supervisorConflicts.push(other.visit);
    }
    if (other.room === offer.room) {
      roomConflicts.push(other.visit);
    }
  }
  return { supervisorConflicts, roomConflicts };
}

// ---- 待核实交接 ---------------------------------------------------------

// 保护通知生效后发生的不相容交接标为待核实；核实结论出来前，
// 不能据补录给同一家庭的下一次会面放行。
export function unresolvedIncompatibleHandoffs(caseId, store) {
  return store.doorSlips
    .filter((s) => {
      const offer = store.latestVersion(s.visit);
      return offer && offer['case'] === caseId;
    })
    .filter((s) => s.action === 'handoff')
    .filter((s) => slipNoticeConflict(s, store) !== null)
    .filter((s) => {
      const verdict = store.verificationOf(s.slip);
      return !verdict || verdict.outcome !== 'resolved-compatible';
    });
}

// ---- 会面放行总判定 -----------------------------------------------------

export function evaluateVisit(visitId, store, atMs = Date.now()) {
  const offer = store.latestVersion(visitId);
  if (!offer) {
    throw Object.assign(new Error(`找不到探视安排 ${visitId}`), { code: 'NOT_FOUND' });
  }
  const checks = [];
  const push = (code, ok, detail) => checks.push({ code, ok, detail });
  const range = slotRange(offer);
  const room = store.room(offer.room);

  // 1. 确认完整性（含监督员变更的确认延续）
  const evidence = consentEvidence(visitId, offer.version, store);
  const missing = evidence.filter((x) => x.status === 'missing').map((x) => x.actor);
  push('consent-complete', missing.length === 0, {
    evidence,
    missing,
    awaiting: missing,
  });

  // 2. 会面室与开放时段
  if (!room) {
    push('room-available', false, { room: offer.room, reason: 'unknown-room' });
  } else {
    const [openFrom, openTo] = room.roomAvailable;
    const ok = hhmmToMs(offer.date, openFrom) <= range.start &&
      hhmmToMs(offer.date, openTo) >= range.end;
    push('room-available', ok, { room: room.room, roomAvailable: room.roomAvailable });
  }

  // 3. 独立签到口（需要隔离的安排，两侧入口必须不同且可分派）
  if (room && room.separate) {
    const distinct = room.firstEntrance !== room.otherEntrance &&
      Boolean(room.firstEntrance) && Boolean(room.otherEntrance);
    push('separate-entrances', distinct, {
      room: room.room,
      firstEntrance: room.firstEntrance,
      otherEntrance: room.otherEntrance,
    });
  } else if (room) {
    push('separate-entrances', true, { room: room.room, separate: false });
  }

  // 4. 指定监督员当班且覆盖整个时段
  const supervisorEntry = room?.supervisors.find((entry) => supervisorCovers(entry, offer));
  push('supervisor-available', Boolean(supervisorEntry), {
    required: offer.supervision,
    schedule: room?.supervisors ?? [],
  });

  // 5/6. 跨家庭双预订（只对别人已确认的安排计数）
  const { supervisorConflicts, roomConflicts } = doubleBookings(offer, store);
  push('supervisor-no-double-booking', supervisorConflicts.length === 0, { conflicts: supervisorConflicts });
  push('room-no-double-booking', roomConflicts.length === 0, { conflicts: roomConflicts });

  // 7. 保护通知相容性
  const notices = noticesOverlappingSlot(offer, atMs, store);
  const conflict = offerNoticeConflict(offer, notices, store, atMs);
  push('protection-compatible', conflict === null, {
    notices: notices.map((n) => n.notice),
    conflict,
  });

  // 8. 既往不相容交接的待核实状态
  const pending = unresolvedIncompatibleHandoffs(offer['case'], store).map((s) => s.slip);
  push('prior-handoff-verified', pending.length === 0, { pendingVerification: pending });

  const blockers = checks.filter((c) => !c.ok).map((c) => c.code);
  return {
    visit: visitId,
    case: offer['case'],
    operative: offer,
    slot: { start: iso(range.start), end: iso(range.end) },
    checks,
    clear: blockers.length === 0,
    blockers,
    confirmed: missing.length === 0,
    awaitingConfirmations: missing,
    activeNotices: notices.map((n) => n.notice),
    pendingVerification: pending,
    evaluatedAt: iso(atMs),
  };
}

// ---- 现场时间线与状态 ---------------------------------------------------

const NEXT_STEP = {
  arrived: '等待现场人员登记下一步（单独等候/批准代理接回/取消）',
  'wait-separated': '单独等候，由值班员安排隔离等待区',
  'proxy-pickup': '由已批准代理接回，代理在对应侧入口签到',
  cancelled: '本次会面已取消，按取消流程离场',
  handoff: '按交接回执进入会面室',
};

export function reconcileTimeline(visitId, store) {
  const offer = store.latestVersion(visitId);
  if (!offer) {
    throw Object.assign(new Error(`找不到探视安排 ${visitId}`), { code: 'NOT_FOUND' });
  }
  const slips = store.doorSlips
    .filter((s) => s.visit === visitId)
    .map((s) => {
      const occurredAt = parseInstant(s.occurredAt, 'occurredAt');
      const receivedAt = parseInstant(s.receivedAt, 'receivedAt');
      const conflict = slipNoticeConflict(s, store);
      const verdict = store.verificationOf(s.slip);
      return {
        kind: 'door-slip',
        slip: s.slip,
        actor: s.actor,
        entrance: s.entrance,
        action: s.action,
        occurredAt: s.occurredAt,
        receivedAt: s.receivedAt,
        lateReported: receivedAt > occurredAt,
        expectedEntrance: entranceFor(s.actor, offer, store),
        entranceMatches: entranceFor(s.actor, offer, store) === null
          ? null
          : entranceFor(s.actor, offer, store) === s.entrance,
        protectionConflict: conflict
          ? { notice: conflict.notice.notice, reason: conflict.reason }
          : null,
        verification: verdict,
        nextStep: NEXT_STEP[s.action] ?? null,
      };
    });

  const actions = store.siteActions
    .filter((a) => a.visit === visitId)
    .map((a) => ({ kind: 'site-action', ...a }));

  const desk = store.deskReplies
    .filter((d) => d.ref === visitId)
    .map((d) => ({ kind: 'desk-reply', ...d }));

  // 业务顺序按实际发生时间解释历史；receivedAt 只用于标识晚报。
  const events = [...slips, ...actions, ...desk]
    .sort((a, b) =>
      Date.parse(a.occurredAt ?? a.at) - Date.parse(b.occurredAt ?? b.at));

  return { visit: visitId, case: offer['case'], events, state: deriveState(visitId, store, events) };
}

export function deriveState(visitId, store, events = null) {
  const timeline = events ?? reconcileTimeline(visitId, store).events;
  const has = (predicate) => timeline.some(predicate);

  if (has((e) => e.action === 'cancel' || e.action === 'cancelled')) return 'cancelled';
  // 完成只能来自核实通过的交接或工作人员的完成登记；保护变更后绝不自动完成。
  const incompatiblePending = has((e) =>
    e.kind === 'door-slip' && e.protectionConflict &&
        (!e.verification || e.verification.outcome !== 'resolved-compatible'));
  if (incompatiblePending) return 'pending-verification';
  if (has((e) => e.action === 'complete')) return 'completed';
  if (has((e) =>
    e.kind === 'door-slip' && e.action === 'handoff' && !e.protectionConflict)) {
    return 'completed';
  }
  if (has((e) => e.kind === 'door-slip' && e.action === 'arrived')) return 'waiting';
  return isFullyConfirmed(visitId, store) ? 'confirmed' : 'arranged';
}

// ---- 角色视图 -----------------------------------------------------------

// 各方只看自己的预约：自己的入口、自己要联系的站方人员；
// 对方入口、住址、联系方式以及代理身份都不出现在本方视图里。
export function partyView(visitId, actor, store, atMs = null) {
  const offer = store.latestVersion(visitId);
  if (!offer) {
    throw Object.assign(new Error(`找不到探视安排 ${visitId}`), { code: 'NOT_FOUND' });
  }
  const effectiveAt = atMs ?? slotRange(offer).start;
  const side = sideOfActor(actor, store, offer['case']);
  const evidence = consentEvidence(visitId, offer.version, store);
  const mine = evidence.find((e) => e.actor === actor);
  const evaluation = evaluateVisit(visitId, store, effectiveAt);
  const room = store.room(offer.room);

  return {
    visit: visitId,
    case: offer['case'],
    side,
    date: offer.date,
    hours: offer.hours,
    room: offer.room,
    ownEntrance: entranceFor(actor, offer, store),
    // 站方联系人只给指定监督员这一公开工号，不含任何当事人信息。
    stationContact: { staff: offer.supervision },
    transfer: {
      mode: offer.transferMode,
      proxyUsed: offer.transferMode === 'proxy', // 不暴露代理是谁
    },
    myConfirmation: mine ? {
      status: mine.status,
      version: mine.version,
      confirmedAt: mine.confirmedAt,
    } : { status: 'not-required', version: null, confirmedAt: null },
    clearance: {
      canAttend: evaluation.clear,
      // 对外原因只给中性代码，不带对方侧的任何信息。
      reasons: sanitizedReasons(evaluation.blockers),
    },
    separateWaiting: room?.separate === true,
    viewedAt: iso(atMs),
  };
}

function sanitizedReasons(blockers) {
  const wording = {
    'consent-complete': '尚有确认未完成',
    'room-available': '会面室时段不可用',
    'separate-entrances': '独立签到口安排未就绪',
    'supervisor-available': '指定监督员暂不可用',
    'supervisor-no-double-booking': '监督员时段冲突',
    'room-no-double-booking': '会面室时段冲突',
    'protection-compatible': '现行保护安排要求调整交接方式',
    'prior-handoff-verified': '上一次交接待站方核实',
  };
  return blockers.map((code) => ({ code, message: wording[code] ?? code }));
}

// 值班员视图：我负责哪一段、哪段已由别人接妥、谁还没确认。
export function staffBoard(viewerStaff, store, atMs = null) {
  return store.visits().map((visitId) => {
    const offer = store.latestVersion(visitId);
    // 未给评估时刻时，按每个安排自己的当日评估（合成资料时间在未来）
    const effectiveAt = atMs ?? slotRange(offer).start;
    const evaluation = evaluateVisit(visitId, store, effectiveAt);
    const room = store.room(offer.room);
    return {
      visit: visitId,
      case: offer['case'],
      date: offer.date,
      hours: offer.hours,
      room: offer.room,
      owner: offer.supervision,
      mine: offer.supervision === viewerStaff,
      // 入口归属只对值班员和相应侧可见，值班员看得到两侧。
      entrances: room ? {
        first: room.firstEntrance,
        other: room.otherEntrance,
        separate: room.separate,
      } : null,
      state: deriveState(visitId, store),
      canAttend: evaluation.clear,
      blockers: evaluation.blockers,
      awaitingConfirmations: evaluation.awaitingConfirmations,
      activeNotices: evaluation.activeNotices,
      pendingVerification: evaluation.pendingVerification,
    };
  }).sort((a, b) =>
    `${a.date}${a.hours[0]}`.localeCompare(`${b.date}${b.hours[0]}`));
}

// 调解员延续同一安排的下一次合法办理。新时段需要双方重新确认；
// 若本次存在待核实交接，允许延续但新会面会被 prior-handoff-verified 拦住。
export function continueVisit(visitId, nextDate, nextHours, store) {
  const source = store.latestVersion(visitId);
  if (!source) {
    throw Object.assign(new Error(`找不到探视安排 ${visitId}`), { code: 'NOT_FOUND' });
  }
  const seq = store.visits().filter((id) => id.startsWith(`${visitId}-N`)).length + 1;
  const nextVisit = `${visitId}-N${seq}`;
  const copy = {
    visit: nextVisit,
    case: source['case'],
    version: 1,
    room: source.room,
    date: nextDate,
    hours: nextHours,
    supervision: source.supervision,
    transferMode: source.transferMode,
    proxy: source.proxy,
  };
  store.addOffer(copy);
  const history = reconcileTimeline(visitId, store);
  return {
    created: nextVisit,
    offer: copy,
    sourceState: history.state,
    note: '新时段需双方确认；来源会面的待核实交接未结清前不会放行。',
  };
}
