// z-lib.sk 端到端：搜索三体 + 详情 + 下载
import { search, getDetail, downloadFile } from '../lib/host/zlib.js';

const COOKIE = process.env.ZLIB_COOKIE;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROXY = 'http://127.0.0.1:7890';

// 1) 搜索三体（z-lib.sk 为书源）
const found = await search('三体 刘慈欣', { proxy: PROXY, cookie: COOKIE, mirrors: [{ base: 'https://z-lib.sk', searchPath: (q) => `/s?q=${encodeURIComponent(q)}`, challenge: false }] });
console.log('命中镜像:', found.base, '| 候选:', found.results.length);
for (const r of found.results.slice(0, 6)) {
  console.log('-', (r.title||'').slice(0, 40), '|', r.author, '|', r.ext, r.size, r.lang, '|', r.href);
}

// 2) 详情页
const target = found.results.find((r) => (r.lang||'').toLowerCase().includes('chi')) || found.results[0];
if (!target) { console.log('无结果'); process.exit(1); }
console.log('\n详情页:', found.base + target.href);
const detail = await getDetail(target.href, { proxy: PROXY, cookie: COOKIE, base: found.base, mirrors: [{ base: 'https://z-lib.sk', challenge: false }] });
console.log('title:', detail.title.slice(0, 60));
console.log('dlButtons:', detail.dlButtons.slice(0, 3));
console.log('downloadLinks:', detail.downloadLinks.slice(0, 3));
console.log('loginRequired:', detail.loginRequired);

// 3) 下载第一个可用链接
const dl = detail.dlButtons.find((h) => !h.includes('/login')) || detail.downloadLinks[0];
if (dl) {
  const result = await downloadFile(dl, { proxy: PROXY, cookie: COOKIE, base: found.base, referer: found.base + target.href });
  console.log('\n下载:', result.ok ? `✅ ${result.size} bytes ${result.contentType} ${result.filename}` : `❌ ${result.error}`);
  if (result.ok) require('node:fs').writeFileSync('/tmp/santi_download_test.bin', result.buffer);
} else {
  console.log('无下载链接');
}
