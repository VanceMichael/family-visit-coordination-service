// 调解站服务入口：默认 127.0.0.1:8090，合作方对端默认 127.0.0.1:8080。
import { pathToFileURL } from 'node:url';
import { Store } from './store.mjs';
import { createApp } from './server.mjs';

const fixturesDir = new URL('../fixtures/', import.meta.url);
const store = await Store.load(fixturesDir);
const port = Number(process.env.PORT ?? 8090);
const partnerBaseUrl = process.env.PARTNER_URL ?? 'http://127.0.0.1:8080';

const server = createApp(store, { partnerBaseUrl });
server.listen(port, '127.0.0.1', () => {
  console.log(`调解站服务已监听 http://127.0.0.1:${server.address().port}`);
  console.log(`合作方对端：${partnerBaseUrl}`);
});

export { store, server };
