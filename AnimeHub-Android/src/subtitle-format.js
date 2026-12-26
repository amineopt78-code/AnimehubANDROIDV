export function decodeSubtitle(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('windows-1256').decode(bytes); } // ملفات عربية قديمة
}

export function detectFormat(content, hint = '') {
  if (/^\uFEFF?\s*\[Script Info\]/i.test(content)) return 'ass';
  if (/^\uFEFF?\s*WEBVTT/.test(content)) return 'vtt';
  if (/\d{1,2}:\d{2}:\d{2},\d{1,3}\s*-->/.test(content)) return 'srt';
  const format = String(hint).toLowerCase();
  if (format === 'ssa') return 'ass';
  if (/-->/.test(content)) return 'vtt';
  throw new Error('الملف المحمّل ليس ملف ترجمة مدعوماً (ASS/SRT/VTT)');
}

export function toVtt(content) {
  const lines = String(content || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const out = lines.map(line => {
    if (line.includes('-->')) {
      return line.replace(/(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{1,3})/g,
        (_, h = '0', m, s, ms) => `${h.padStart(2, '0')}:${m}:${s}.${ms.padEnd(3, '0')}`);
    }
    const text = line.replace(/\{\\[^}]*\}/g, '');
    // علامة RTL تبقي علامات الترقيم في مكانها الصحيح.
    return /[\u0600-\u06ff]/.test(text) ? '\u200F' + text : text;
  }).join('\n');
  return /^WEBVTT/.test(out) ? out : 'WEBVTT\n\n' + out;
}

/** يزيح توقيت ملف VTT. الموجب يؤخر ظهور الترجمة والسالب يقدمه. */
export function shiftVtt(vtt, seconds) {
  if (!seconds) return vtt;
  return vtt.split('\n').map(line => !line.includes('-->') ? line
    : line.replace(/(\d{2,}):(\d{2}):(\d{2})\.(\d{3})/g, (_, h, m, s, ms) => {
      const total = Math.max(0, Math.round((h * 3600 + m * 60 + Number(s) + seconds) * 1000) + Number(ms));
      const pad = (n, size = 2) => String(n).padStart(size, '0');
      return `${pad(Math.floor(total / 3600000))}:${pad(Math.floor(total / 60000) % 60)}:${pad(Math.floor(total / 1000) % 60)}.${pad(total % 1000, 3)}`;
    })).join('\n');
}
