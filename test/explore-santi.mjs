import { search, getDetail } from '../lib/host/zlib.js';

// 搜三体
const found = await search('三体', { proxy: 'http://127.0.0.1:7890' });
console.log('命中镜像:', found.base, '| 候选:', found.results.length);
for (const r of found.results.slice(0, 8)) {
  console.log('-', (r.title||'').slice(0,40), '|', r.author, '|', r.ext, r.size, r.lang, '|', r.href);
}
// 详情页（第一个中文三体）
const target = found.results.find(r => r.lang === 'Chinese') || found.results[0];
console.log('\n详情页:', found.base + target.href);
const detail = await getDetail(target.href, { proxy: 'http://127.0.0.1:7890', base: found.base });
console.log('title:', detail.title.slice(0, 60));
console.log('downloadLinks:', detail.downloadLinks);
console.log('dlButtons:', detail.dlButtons);
console.log('loginRequired:', detail.loginRequired);
