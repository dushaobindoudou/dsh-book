import path from 'node:path';
import { promises as fs, readFileSync } from 'node:fs';
/** 登录 Cookie 落在书库目录里的纯文本文件，而不是插件配置。 */
export const COOKIE_FILE = 'zlib-cookie.txt';
/** 同步读取 Cookie（供插件启动/工具回调等同步路径使用）。 */
export function readCookieSync(dir) {
    try {
        const raw = readFileSync(path.join(dir, COOKIE_FILE), 'utf8');
        const line = raw.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith('#'));
        return line || '';
    }
    catch {
        return '';
    }
}
/** 清洗用户粘贴的 Cookie：去掉可选的 `Cookie:` 前缀与换行，限制长度。 */
export function cleanCookie(raw) {
    if (typeof raw !== 'string')
        return '';
    return raw
        .replace(/^\s*cookie\s*:\s*/i, '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 20_000);
}
/** 保存 Cookie 到书库目录（权限 0600）；传空串则删除。 */
export async function saveCookie(dir, raw) {
    const value = cleanCookie(raw);
    const file = path.join(dir, COOKIE_FILE);
    if (!value) {
        try {
            await fs.unlink(file);
        }
        catch { /* 文件不存在 */ }
        return '';
    }
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, value, { encoding: 'utf8', mode: 0o600 });
    try {
        await fs.chmod(file, 0o600);
    }
    catch { /* 某些文件系统不支持 chmod */ }
    return value;
}
