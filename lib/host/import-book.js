import path from 'node:path';
import { unzipSync } from 'fflate';
export function bookFormat(filename, buffer) {
    const ext = path.extname(filename).slice(1).toLowerCase();
    if (ext === 'pdf' && buffer.subarray(0, 1024).includes(Buffer.from('%PDF-')))
        return 'pdf';
    if (ext === 'epub') {
        try {
            const entries = unzipSync(buffer, {
                filter: entry => entry.name === 'META-INF/container.xml' && entry.originalSize <= 1024 * 1024,
            });
            if (entries['META-INF/container.xml']?.length)
                return 'epub';
        }
        catch { /* invalid archive */ }
    }
    if (['txt', 'md', 'markdown'].includes(ext) && !buffer.includes(0)) {
        try {
            new TextDecoder('utf-8', { fatal: true }).decode(buffer);
            return ext === 'txt' ? 'txt' : 'md';
        }
        catch { /* invalid text encoding */ }
    }
    return '';
}
