// 内存仓储：启动时装载合成 fixtures，运行时的登记、确认、通知和现场记录
// 都追加在同一批集合中。进程内状态，重启回到 fixtures 基线。
import { readFile } from 'node:fs/promises';

const FIXTURES = ['authority', 'consents', 'offers', 'spaces'];

export class Store {
  constructor(data) {
    this.authority = data.authority;
    this.consents = data.consents;
    this.offers = data.offers;
    this.spaces = data.spaces;
    // 合作方来源记录（保护登记、门条），同步后进入仓储
    this.protectionNotices = data.protectionNotices ?? [];
    this.doorSlips = data.doorSlips ?? [];
    // 本站现场动作与 desk 回执
    this.siteActions = data.siteActions ?? [];
    this.deskReplies = data.deskReplies ?? [];
    // 经核实处理过的交接（slip -> 核实结论），核实前不允许据此放行
    this.verifications = data.verifications ?? [];
  }

  static async load(fixturesDir) {
    const entries = await Promise.all(FIXTURES.map(async (name) => {
      const raw = await readFile(new URL(`${name}.json`, fixturesDir), 'utf8');
      return [name, JSON.parse(raw)];
    }));
    return new Store(Object.fromEntries(entries));
  }

  // ---- 文书与权限 -------------------------------------------------------

  addAuthority(record) {
    const exists = this.authority.some((x) =>
      x['case'] === record['case'] && x.record === record.record && x.actor === record.actor);
    if (exists) {
      throw Object.assign(new Error('该文书对此人的授权已登记，不能重复登记'), { code: 'CONFLICT' });
    }
    this.authority.push(record);
    return record;
  }

  authorityFor(actor) {
    return this.authority.filter((x) => x.actor === actor && x.scopes.length > 0);
  }

  hasScope(caseId, actor, scope, atMs = Date.now()) {
    return this.authority.some((x) =>
      x['case'] === caseId &&
      x.actor === actor &&
      x.scopes.includes(scope) &&
      Date.parse(x.from) <= atMs &&
      (x.until === null || Date.parse(x.until) > atMs));
  }

  partiesOf(caseId) {
    const roles = new Map();
    for (const row of this.authority.filter((x) => x['case'] === caseId)) {
      if (row.role === 'first-side' || row.role === 'other-side') roles.set(row.actor, row.role);
    }
    return roles;
  }

  proxyActors(caseId) {
    return this.authority
      .filter((x) => x['case'] === caseId && x.role === 'proxy' && x.scopes.includes('handoff'))
      .map((x) => x.actor);
  }

  // ---- 提议版本 ---------------------------------------------------------

  versionsOf(visitId) {
    return this.offers
      .filter((x) => x.visit === visitId)
      .sort((a, b) => a.version - b.version);
  }

  latestVersion(visitId) {
    return this.versionsOf(visitId).at(-1) ?? null;
  }

  offerAt(visitId, version) {
    return this.offers.find((x) => x.visit === visitId && x.version === version) ?? null;
  }

  addOffer(offer) {
    if (this.offerAt(offer.visit, offer.version)) {
      throw Object.assign(
        new Error(`探视 ${offer.visit} 的第 ${offer.version} 版提议已存在`),
        { code: 'CONFLICT' });
    }
    this.offers.push(offer);
    return offer;
  }

  nextVersion(visitId) {
    const latest = this.latestVersion(visitId);
    return latest ? latest.version + 1 : 1;
  }

  // ---- 确认 -------------------------------------------------------------

  consentsOf(visitId) {
    return this.consents.filter((x) => x.visit === visitId);
  }

  findConsent(visitId, version, actor) {
    return this.consents.find((x) =>
      x.visit === visitId && x.version === version && x.actor === actor) ?? null;
  }

  addConsent(consent) {
    // 先校验权限，再判重：无权确认不应暴露他人是否已签
    const offer = this.offerAt(consent.visit, consent.version);
    if (!offer) {
      throw Object.assign(new Error('该提议版本不存在'), { code: 'NOT_FOUND' });
    }
    if (!this.hasScope(offer['case'], consent.actor, 'consent',
      Date.parse(consent.confirmedAt))) {
      throw Object.assign(new Error('该方在此文书下没有确认权限'), { code: 'FORBIDDEN' });
    }
    const existing = this.findConsent(consent.visit, consent.version, consent.actor);
    if (existing) {
      throw Object.assign(new Error('该方对此版本已确认，不能重复确认'), { code: 'CONFLICT' });
    }
    this.consents.push(consent);
    return consent;
  }

  withdrawConsent(visitId, actor, atMs) {
    const signed = this.consents
      .filter((x) => x.visit === visitId && x.actor === actor)
      .sort((a, b) => Date.parse(b.confirmedAt) - Date.parse(a.confirmedAt));
    const target = signed[0];
    if (!target) {
      throw Object.assign(new Error('该方没有可撤回的确认'), { code: 'NOT_FOUND' });
    }
    this.consents = this.consents.filter((x) => x !== target);
    // 撤回只移除本人的同意；房间占用与他人确认保留，等待工作人员处理。
    this.siteActions.push({
      action: 'consent-withdrawn', visit: visitId, actor,
      at: new Date(atMs).toISOString(), withdrawnVersion: target.version,
    });
    return target;
  }

  // ---- 场地 -------------------------------------------------------------

  room(roomId) {
    return this.spaces.find((x) => x.room === roomId) ?? null;
  }

  // ---- 保护通知 ---------------------------------------------------------

  addProtectionNotice(notice) {
    if (this.protectionNotices.some((x) => x.notice === notice.notice)) {
      throw Object.assign(new Error(`保护通知 ${notice.notice} 已存在`), { code: 'CONFLICT' });
    }
    this.protectionNotices.push(notice);
    return notice;
  }

  endProtectionNotice(noticeId, atMs) {
    const notice = this.protectionNotices.find((x) => x.notice === noticeId);
    if (!notice) throw Object.assign(new Error('找不到该保护通知'), { code: 'NOT_FOUND' });
    if (notice.state !== 'active') {
      throw Object.assign(new Error('只有生效中的通知可以撤回'), { code: 'CONFLICT' });
    }
    notice.state = 'ended';
    notice.endsAt = new Date(atMs).toISOString();
    // 撤回通知不恢复任何已取消的同意，也不保留/恢复房间占用。
    this.siteActions.push({
      action: 'notice-ended', notice: noticeId, at: notice.endsAt,
    });
    return notice;
  }

  replaceProtectionFeeds(records) {
    this.protectionNotices = records.map((x) => ({ ...x }));
  }

  replaceDoorSlips(records) {
    this.doorSlips = records.map((x) => ({ ...x }));
  }

  addDoorSlip(slip) {
    if (this.doorSlips.some((x) => x.slip === slip.slip)) {
      throw Object.assign(new Error(`门条 ${slip.slip} 已存在`), { code: 'CONFLICT' });
    }
    this.doorSlips.push(slip);
    return slip;
  }

  addSiteAction(entry) {
    this.siteActions.push(entry);
    return entry;
  }

  addDeskReply(entry) {
    this.deskReplies.push(entry);
    return entry;
  }

  markVerified(slipId, outcome, atMs, actor) {
    const known = this.verifications.find((x) => x.slip === slipId);
    if (known) throw Object.assign(new Error('该门条已有核实结论'), { code: 'CONFLICT' });
    this.verifications.push({
      slip: slipId, outcome, at: new Date(atMs).toISOString(), by: actor,
    });
  }

  verificationOf(slipId) {
    return this.verifications.find((x) => x.slip === slipId) ?? null;
  }

  visits() {
    return [...new Set(this.offers.map((x) => x.visit))].sort();
  }
}
