import { search } from '../lib/host/zlib.js';
const found = await search('Atomic Habits', { proxy: 'http://127.0.0.1:7890' });
console.log('命中镜像:', found.base, '| 候选数:', found.results.length);
for (const r of found.results.slice(0, 3)) {
  console.log('-', r.title, '|', r.author, '|', r.ext, r.size, r.lang, '|', r.href);
}
