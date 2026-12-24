// قائمة انتظار الترجمة. تعيد استخدام محرك التطبيق نفسه (المزودات + Gemini).
import { discoverSources, isArabicTrack } from '../AnimeHub-Android/src/anivexa.js';
import { translateSubtitle, parseCues } from '../AnimeHub-Android/src/translate.js';
import { rankSources, findUsable } from '../AnimeHub-Android/src/source-subtitle.js';
import { decodeSubtitle } from '../AnimeHub-Android/src/subtitle-format.js';

export async function downloadTrack(track) {
  const response = await fetch(track.url, { headers: track.headers || {}, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('تنزيل الملف: HTTP ' + response.status);
  return decodeSubtitle(new Uint8Array(await response.arrayBuffer()));
}

export const jobKey = (anilistId, episode) => `${anilistId}:${episode}`;

export function createQueue(store, {
  apiKey, concurrency = 1, delayMs = 5000, graceMs = 20000, fast = false,
  discover = discoverSources, download = downloadTrack, translate = translateSubtitle
} = {}) {
  const { data } = store;
  const running = new Map();
  let timer = null;
  // ما كان قيد التنفيذ عند إغلاق الخادم يعود إلى الانتظار.
  for (const job of Object.values(data.jobs)) if (job.status === 'processing') job.status = 'pending';

  function set(job, changes) {
    Object.assign(job, changes, { updatedAt: new Date().toISOString() });
    store.save();
  }

  function pause(reason = '') {
    data.paused = true;
    data.pausedReason = reason;
    for (const controller of running.values()) controller.abort();
    store.save();
  }

  async function process(key, job, signal) {
    if (store.hasTranslation(key)) return set(job, { status: 'completed', note: 'موجودة مسبقاً', error: '' });
    // لا ننتظر المزودات البطيئة: مهلة قصيرة بعد وصول أول ترجمة ثم نكمل.
    const search = new AbortController();
    const stopSearch = () => search.abort();
    signal.addEventListener('abort', stopSearch, { once: true });
    let grace = null;
    let results;
    try {
      ({ results } = await discover({ id: 'anilist-' + job.anilistId, title: job.title }, job.episode, {
        signal: search.signal,
        onUpdate: result => { if (!grace && result.state === 'done' && result.tracks.length) grace = setTimeout(stopSearch, graceMs); }
      }));
    } finally {
      clearTimeout(grace);
      signal.removeEventListener('abort', stopSearch);
    }
    if (signal.aborted) return;
    const tracks = results.flatMap(r => r.tracks);
    const arabic = await findUsable(tracks.filter(isArabicTrack), download);
    if (arabic.track) {
      store.putTranslation(key, { format: parseCues(arabic.content).format, content: arabic.content, origin: 'provider', provider: arabic.track.provider });
      return set(job, { status: 'completed', note: 'ترجمة عربية جاهزة من ' + arabic.track.provider, error: '' });
    }
    const source = await findUsable(rankSources(tracks), download);
    if (signal.aborted) return;
    if (!source.track) {
      const failures = [...arabic.failures, ...source.failures];
      const providerErrors = results.filter(r => r.state === 'error').map(r => `${r.provider}: ${r.message}`);
      // فشل التنزيل أو المزودات يختلف عن عدم وجود ترجمة أصلاً.
      return set(job, failures.length
        ? { status: 'failed', error: failures.join(' | ') }
        : { status: 'no_subtitle', error: providerErrors.join(' | ') });
    }
    if (!apiKey) throw Object.assign(new Error('GEMINI_API_KEY غير مضبوط على الخادم'), { code: 'auth' });
    const result = await translate(source.content, {
      apiKey, title: job.title, signal, fast, partial: job.partial || {},
      onBatch: done => set(job, { partial: done }),
      onProgress: progress => set(job, { progress })
    });
    store.putTranslation(key, { ...result, origin: 'gemini', provider: source.track.provider });
    delete job.partial;
    set(job, { status: 'completed', progress: 100, note: 'ترجمة آلية', error: '' });
  }

  async function run(key, job) {
    const controller = new AbortController();
    running.set(key, controller);
    set(job, { status: 'processing', attempts: (job.attempts || 0) + 1, progress: 0 });
    try {
      await process(key, job, controller.signal);
      if (controller.signal.aborted && job.status === 'processing') set(job, { status: 'pending' });
    } catch (error) {
      if (controller.signal.aborted) set(job, { status: 'pending' });
      else if (['quota', 'busy', 'auth', 'model'].includes(error.code)) {
        set(job, { status: 'pending', error: error.message });
        pause(error.message); // مشكلة عامة: لا فائدة من تجربة بقية الحلقات.
      } else set(job, { status: 'failed', error: error.message });
    } finally {
      running.delete(key);
      schedule();
    }
  }

  function tick() {
    timer = null;
    if (data.paused) return;
    const next = Object.entries(data.jobs).find(([key, job]) => job.status === 'pending' && !running.has(key));
    if (!next || running.size >= concurrency) return;
    run(...next);
    if (running.size < concurrency) schedule();
  }
  function schedule() {
    if (!timer && !data.paused) timer = setTimeout(tick, delayMs);
  }

  return {
    pause,
    resume() { data.paused = false; data.pausedReason = ''; store.save(); schedule(); },
    add(anilistId, title, episodes) {
      let added = 0;
      let skipped = 0;
      for (const episode of episodes) {
        const key = jobKey(anilistId, episode);
        const job = data.jobs[key];
        if (store.hasTranslation(key) || (job && job.status !== 'failed' && job.status !== 'no_subtitle')) { skipped += 1; continue; }
        data.jobs[key] = { ...job, anilistId, title, episode, status: 'pending', error: '', updatedAt: new Date().toISOString() };
        added += 1;
      }
      store.save();
      schedule();
      return { added, skipped };
    },
    retry() {
      let count = 0;
      for (const job of Object.values(data.jobs)) if (job.status === 'failed' || job.status === 'no_subtitle') { set(job, { status: 'pending', error: '' }); count += 1; }
      schedule();
      return count;
    },
    stop() { clearTimeout(timer); timer = null; data.paused = true; for (const c of running.values()) c.abort(); },
    start: schedule
  };
}
