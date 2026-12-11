// 端到端：书源配置自动更新（本地 HTTP 模拟 GitHub 远程源）
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadSources, refreshSources, enabledMirrors } from '../lib/host/sources.js';

const dir = path.join(os.tmpdir(), 'dshb-sources-test-' + Date.now());
await fs.mkdir(dir, { recursive: true });

const remoteJson = {
  version: 2,
  mirrors: [
    { base: 'https://mirror-a.example', name: 'Mirror A', challenge: false, searchStyle: 'query', enabled: true },
    { base: 'https://mirror-b.example', name: 'Mirror B', challenge: true, searchStyle: 'path', enabled: false },
  ],
};
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(remoteJson));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/sources.json`;

// 1) 无远程配置：用内置默认
const s1 = await loadSources(dir, {});
console.log('无配置默认镜像数:', enabledMirrors(s1).length, '(应=3)');
if (enabledMirrors(s1).length !== 3) throw new Error('默认书源失败');

// 2) 配了远程 URL：自动拉取并写回本地
const s2 = await loadSources(dir, { url });
console.log('远程拉取后镜像数:', enabledMirrors(s2).length, '(应=1, Mirror B 停用)');
console.log('source:', s2.source, '| updatedAt:', s2.updatedAt);
if (enabledMirrors(s2)[0].base !== 'https://mirror-a.example') throw new Error('远程书源未生效');

// 3) 本地文件已写回
const local = JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf-8'));
if (local.mirrors.length !== 2) throw new Error('本地写回失败');
console.log('本地 sources.json 已写回 ✓');

// 4) 远程挂了：回退本地，不抛错
server.close();
const s3 = await refreshSources(dir, { url });
console.log('远程失效后回退:', s3.ok === false ? 'OK（沿用本地）' : 'FAIL', s3.reason || '');
if (s3.ok) throw new Error('远程失效时应回退');

await fs.rm(dir, { recursive: true, force: true });
console.log('\nSOURCES E2E OK');
