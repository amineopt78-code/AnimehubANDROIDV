// قارئ ZIP صغير بلا تبعيات. كل شيء في الذاكرة: لا يُكتب أي اسم من الأرشيف على القرص.
import { inflateRawSync } from 'node:zlib';

export const SUBTITLE_NAME = /\.(ass|ssa|srt|vtt)$/i;
export const LIMITS = { zipBytes: 64 * 1024 * 1024, entries: 3000, subtitles: 1500, fileBytes: 8 * 1024 * 1024, totalBytes: 300 * 1024 * 1024, ratio: 200 };

const fail = (status, message) => Object.assign(new Error(message), { status });
const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = bytes => { let c = 0xffffffff; for (const b of bytes) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

function decodeName(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('windows-1256').decode(bytes); }
}
const unsafe = name => name.startsWith('/') || /^[a-z]:/i.test(name) || name.includes('\0') || name.split('/').includes('..');

/** يعيد { files: [{ name, size, read() }], ignored, rejected: [{ name, reason }] } */
export function readZip(buffer, limits = LIMITS) {
  if (buffer.length > limits.zipBytes) throw fail(413, 'ملف ZIP أكبر من الحد المسموح');
  let end = -1;
  for (let i = buffer.length - 22; i >= 0 && i >= buffer.length - 65557; i--) if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw fail(400, 'ملف ZIP تالف أو غير مكتمل');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw fail(400, 'صيغة ZIP64 غير مدعومة، قسّم الأرشيف');
  if (count > limits.entries) throw fail(413, 'عدد الملفات داخل ZIP يتجاوز الحد');
  const files = [];
  const rejected = [];
  let ignored = 0;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) throw fail(400, 'فهرس ZIP تالف');
    const flags = buffer.readUInt16LE(at + 8), method = buffer.readUInt16LE(at + 10), crc = buffer.readUInt32LE(at + 16);
    const packed = buffer.readUInt32LE(at + 20), size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28), skip = buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = decodeName(buffer.subarray(at + 46, at + 46 + nameLength)).replace(/\\/g, '/');
    at += 46 + nameLength + skip;
    if (name.endsWith('/')) continue;
    if (unsafe(name)) { rejected.push({ name, reason: 'مسار غير آمن' }); continue; }
    if (!SUBTITLE_NAME.test(name) || /(^|\/)(__MACOSX\/|\._)/.test(name)) { ignored++; continue; }
    if (flags & 1) { rejected.push({ name, reason: 'ملف مشفّر' }); continue; }
    if (method !== 0 && method !== 8) { rejected.push({ name, reason: 'طريقة ضغط غير مدعومة' }); continue; }
    if (size > limits.fileBytes) { rejected.push({ name, reason: 'أكبر من الحد المسموح للملف' }); continue; }
    if (size > 1024 * 1024 && size > packed * limits.ratio) { rejected.push({ name, reason: 'نسبة ضغط مريبة' }); continue; }
    total += size;
    if (total > limits.totalBytes) throw fail(413, 'الحجم بعد فك الضغط يتجاوز الحد');
    if (files.length >= limits.subtitles) throw fail(413, 'عدد ملفات الترجمة يتجاوز الحد');
    files.push({
      name, size,
      read() {
        if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) throw new Error('ملف تالف داخل ZIP');
        const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
        const data = buffer.subarray(start, start + packed);
        let out;
        // maxOutputLength يوقف أي ملف يكذب في حجمه المعلن.
        try { out = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, size) }); }
        catch { throw new Error('تعذر فك ضغط الملف (تالف)'); }
        if (out.length !== size || crc32(out) !== crc) throw new Error('الملف تالف (فشل فحص CRC)');
        return out;
      }
    });
  }
  return { files, ignored, rejected };
}
