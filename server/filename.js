// استخراج رقم الحلقة والموسم من اسم الملف. عند الشك لا نقرر: نطلب مراجعة.
const NOISE = /(?<![a-z0-9])(?:\d{3,4}p|[xh]\.?26[45]|10[ -]?bit|8[ -]?bit|bd|web(?:-?dl|rip)?|blu-?ray|aac|flac|hevc)(?![a-z0-9])/gi;
const SPECIAL = /(?<![a-z])(?:ova|oad|ona|sp|specials?|movie|ncop|nced|pv|recap)(?![a-z])|فيلم|خاصة|أوفا/i;

export function seasonFromText(text) {
  const match = String(text).match(/(?<![a-z0-9])(?:season[ ._-]*(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)[ ._-]+season|s(\d{1,2})(?=[ ._-]*(?:e\d|-|$|\/)))/i)
    || String(text).match(/الموسم[ ._-]*(\d{1,2})/);
  return match ? Number(match.slice(1).find(Boolean)) : 0;
}

export function parseFileName(path) {
  const parts = String(path).split('/');
  const base = parts.pop().replace(/\.(ass|ssa|srt|vtt)$/i, '').replace(/\.(ar|ara|arabic)$/i, '');
  const tags = [...base.matchAll(/\[([^\]]*)\]/g)].map(m => m[1].trim());
  const translator = tags.find(t => t && !/^\d+(v\d)?$/i.test(t) && !/^[0-9a-f]{8}$/i.test(t) && t.replace(NOISE, '').replace(/[^\p{L}]/gu, '')) || '';
  const bracketNumber = tags.find(t => /^\d{1,4}(v\d)?$/i.test(t));
  const clean = base.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(NOISE, ' ').replace(/\s+/g, ' ').trim();
  let season = seasonFromText(clean) || seasonFromText(parts.join('/') + '/');
  const special = SPECIAL.test(clean) || SPECIAL.test(parts.join('/'));
  let episode = null;
  let confidence = 'none';
  const sure = value => { episode = Number(value); confidence = 'sure'; };
  let m;
  if ((m = clean.match(/(?<![a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,4})(?![\d])/i))) { season = Number(m[1]); sure(m[2]); }
  else if ((m = clean.match(/(?<![a-z])(?:episode|ep|e)[ ._-]*(\d{1,4}(?:\.5)?)(?!\d)/i))) sure(m[1]);
  else if ((m = clean.match(/الحلقة[ ._-]*(\d{1,4})/))) sure(m[1]);
  else if ((m = [...clean.matchAll(/(?:^|\s)-\s*(\d{1,4}(?:\.5)?)(?:v\d)?(?=$|\s)/gi)].pop())) sure(m[1]);
  else if ((m = clean.match(/^(\d{1,4})(?:v\d)?$/i))) sure(m[1]);
  else if (bracketNumber) sure(parseInt(bracketNumber, 10));
  // رقم مجرد في آخر الاسم قد يكون جزءاً من العنوان (Mob Psycho 100): اقتراح فقط.
  else if ((m = clean.match(/[ ._](\d{1,4})$/))) { episode = Number(m[1]); confidence = 'guess'; }
  const series = clean.replace(/(?<![a-z])(?:s\d{1,2}[ ._-]?e\d+|episode|ep|e(?=\d))[ ._-]*\d*.*$/i, '').replace(/\s*-?\s*\d+(?:\.5)?(?:v\d)?$/i, '').replace(/[._]+/g, ' ').replace(/[\s-]+$/, '').trim().toLowerCase();
  return { episode, confidence, season, special: special || (episode !== null && !Number.isInteger(episode)), translator, series };
}
