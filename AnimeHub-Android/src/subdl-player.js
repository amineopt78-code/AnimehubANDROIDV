// ربط نتيجة SubDL بقائمة الترجمات في المشغل. منفصل عن main.js حتى يمكن اختباره.

/** ما يرسله التطبيق للخادم: كل أسماء الأنمي المعروفة والسنة ورقم الحلقة. */
export function subdlQuery(anime, episode) {
  const titles = [...(anime.names || []), ...String(anime.keywords || '').split(/[،,|;]/), anime.titleJa]
    .map(v => String(v || '').trim()).filter(Boolean);
  return { title: anime.title, titles: [...new Set(titles)].slice(0, 20), year: anime.year || '', episode: Number(episode) };
}

/** ينتظر المزودات حتى تنتهي أو تمر المهلة، أيهما أسبق. */
export async function waitForProviders(promise, ms) {
  let timer;
  await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}

/** يبحث، ويضيف النتيجة للقائمة، ويفعّلها ما لم يكن هناك اختيار آخر، ثم يحفظها. */
export async function applySubDL({ query, search, cancelled, canSelect, add, use, save }) {
  try {
    const found = await search(query);
    if (cancelled()) return { added: false, message: '' };
    if (!found?.content) return { added: false, message: 'رد الخادم لا يحتوي ملف ترجمة' };
    const track = { content: found.content, format: found.format, label: 'العربية', language: 'ar', provider: 'SubDL' };
    const selected = canSelect();
    add(track, selected);
    // فشل الحفظ لا يمنع العرض.
    await Promise.resolve().then(() => save(track)).catch(() => {});
    if (selected && !cancelled()) await use(track);
    return { added: true, message: '' };
  } catch (error) {
    return { added: false, message: cancelled() ? '' : error.message || 'تعذر البحث في SubDL' };
  }
}
