// 合作方对端适配：拉取 protection-register / door-slips 源记录，
// 并按对端协议逐次读取 desk 流水回执（重复请求返回最后一条）。
const FEEDS = ['protection-register', 'door-slips'];

async function getJson(url) {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) {
    throw Object.assign(
      new Error(`对端返回 ${response.status}`),
      { code: 'UPSTREAM_ERROR', status: response.status });
  }
  return response.json();
}

export async function health(baseUrl) {
  return getJson(`${baseUrl}/health`);
}

export async function pullFeeds(baseUrl) {
  const out = {};
  for (const source of FEEDS) {
    const payload = await getJson(`${baseUrl}/feeds/${source}`);
    if (!Array.isArray(payload.records)) {
      throw Object.assign(new Error(`来源 ${source} 的记录格式不正确`), { code: 'UPSTREAM_BAD_SHAPE' });
    }
    out[source] = payload.records;
  }
  return out;
}

// 同步进仓储：以源端报送为准替换对应集合，保留本站自己的现场登记。
export function ingest(store, feeds) {
  if (feeds['protection-register']) {
    store.replaceProtectionFeeds(feeds['protection-register']);
  }
  if (feeds['door-slips']) {
    store.replaceDoorSlips(feeds['door-slips']);
  }
}

export async function deskStatus(baseUrl, visitId, extra = {}) {
  const response = await fetch(`${baseUrl}/exchange/desk`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'status', ref: visitId, ...extra }),
  });
  const body = await response.json().catch(() => ({}));
  return { http: response.status, body };
}

export async function pullAndStore(store, baseUrl) {
  const feeds = await pullFeeds(baseUrl);
  ingest(store, feeds);
  return feeds;
}
