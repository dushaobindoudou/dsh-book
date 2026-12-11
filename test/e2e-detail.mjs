import { getDetail, downloadFile } from '../lib/host/zlib.js';
const base = 'https://z-lib.id';
const d = await getDetail('/book/atomic-habits-zlibrary', { proxy: 'http://127.0.0.1:7890', base });
console.log('详情页标题:', d.title.slice(0, 60));
console.log('dlButtons:', d.dlButtons);
console.log('downloadLinks:', d.downloadLinks);
console.log('loginRequired:', d.loginRequired);
const dl = await downloadFile(d.dlButtons[0], { proxy: 'http://127.0.0.1:7890', base, cookie: '' });
console.log('无 cookie 下载:', dl.ok, dl.needLogin ? '(needLogin ✓)' : dl.error);
