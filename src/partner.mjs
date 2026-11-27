import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const dataUrl = new URL('../fixtures/partner.json', import.meta.url);

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  let bytes = '';
  for await (const chunk of request) {
    bytes += chunk;
    if (Buffer.byteLength(bytes) > 16_384) {
      throw new Error('请求超过 16 KiB');
    }
  }
  return JSON.parse(bytes);
}

export async function createPartner() {
  const data = JSON.parse(await readFile(dataUrl, 'utf8'));
  const counters = new Map();

  return createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && pathname === '/health') {
        return send(response, 200, { status: 'ok' });
      }
      const matched = /^\/(feeds|exchange)\/([a-z][a-z0-9-]*)$/.exec(pathname);
      if (!matched) {
        return send(response, 404, { error: '找不到此入口' });
      }
      const [, type, source] = matched;
      if (type === 'feeds' && request.method === 'GET' && Object.hasOwn(data.feeds, source)) {
        return send(response, 200, { records: data.feeds[source] });
      }
      if (type === 'exchange' && request.method === 'POST') {
        const { op, ref } = (await readBody(request)) ?? {};
        const transcript = data.exchanges.find((item) =>
          item.source === source && item.op === op && item.ref === ref);
        if (!transcript) {
          return send(response, 404, { error: '该对端没有这个请求的回放记录' });
        }
        const offset = counters.get(transcript) ?? 0;
        const reply = transcript.replies[Math.min(offset, transcript.replies.length - 1)];
        counters.set(transcript, offset + 1);
        return send(response, reply.http, reply.body);
      }
      return send(response, 404, { error: '找不到该业务来源' });
    } catch {
      return send(response, 400, { error: '请求应为不超过 16 KiB 的 JSON' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8080);
  const server = await createPartner();
  server.listen(port, '127.0.0.1', () => {
    console.log(`对端服务已监听 http://127.0.0.1:${server.address().port}`);
  });
}
