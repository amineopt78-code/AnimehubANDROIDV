// قائمة انتظار الترجمة. تعيد استخدام محرك التطبيق نفسه (المزودات + Gemini).
import { discoverSources, isArabicTrack } from '../AnimeHub-Android/src/anivexa.js';
import { translateSubtitle, parseCues } from '../AnimeHub-Android/src/translate.js';
import { rankSources, findUsable } from '../AnimeHub-Android/src/source-subtitle.js';
import { decodeSubtitle } from '../AnimeHub-Android/src/subtitle-format.js';
import { discoverSubDLTrack } from './subdl.js';

export async function downloadTrack(track, signal) {
  const timeout = AbortSignal.timeout(20000);
  const response = await fetch(track.url, { headers: track.headers || {}, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw new Error('تنزيل الملف: HTTP ' + response.status);
  return decodeSubtitle(new Uint8Array(await response.arrayBuffer()));
}

export const jobKey = (anilistId, episode) => `${anilistId}:${episode}`;

export function createQueue(store, {
  apiKey, subdlApiKey, concurrency = 1, delayMs = 5000, graceMs = 20000, fast = false,
  discover = discoverSources, findSubDL = discoverSubDLTrack, download = downloadTrack, translate = translateSubtitle,
  ready = () => Boolean(apiKey), canRun = () => true,
  jobTimeoutMs = 20 * 60000, maxAttempts = 3, retryBaseMs = 60000, resumeMs = { busy: 5 * 60000, quota: 60 * 60000 }
} = {}) {
  const { data } = store;
  const running = new Map();
  let timer = null;
  let resumeTimer = null;
  let discovering = 0;
  // ما كان قيد التنفيذ عند إغلاق الخادم يعود إلى الانتظار.
  for (const job of Object.values(data.jobs)) if (job.status === 'processing') job.status = 'pending';

  function set(job, changes) {
    Object.assign(job, changes, { updatedAt: new Date().toISOString() });
    store.save();
  }

  function resume() {
    clearTimeout(resumeTimer);
    data.paused = false;
    data.pausedReason = '';
    store.save();
    schedule();
  }

  function pause(reason = '') {
    clearTimeout(resumeTimer);
    data.paused = true;
    data.pausedReason = reason;
    for (const controller of running.values()) controller.abort();
    store.save();
  }

  async function process(key, job, signal) {
    await store.pull?.(key); // الكاش المركزي قبل أي مصدر خارجي.
    if (store.hasTranslation(key)) return set(job, { status: 'completed', note: 'موجودة مسبقاً', error: '' });
    // لا ننتظر المزودات البطيئة: مهلة قصيرة بعد وصول أول ترجمة ثم نكمل.
    const search = new AbortController();
    const stopSearch = () => search.abort();
    signal.addEventListener('abort', stopSearch, { once: true });
    let grace = null;
    let results;
    discovering += 1;
    try {
      ({ results } = await discover({ id: 'anilist-' + job.anilistId, title: job.title }, job.episode, {
        signal: search.signal, concurrency: 5,
        onUpdate: result => { if (!grace && result.state === 'done' && result.tracks.length) grace = setTimeout(stopSearch, graceMs); }
      }));
    } finally {
      discovering -= 1;
      clearTimeout(grace);
      signal.removeEventListener('abort', stopSearch);
    }
    if (signal.aborted) return;
    const tracks = results.flatMap(r => r.tracks);
    const arabic = await findUsable(tracks.filter(isArabicTrack), track => download(track, signal));
    if (arabic.track) {
      store.putTranslation(key, { format: parseCues(arabic.content).format, content: arabic.content, origin: 'provider', provider: arabic.track.provider });
      return set(job, { status: 'completed', note: 'ترجمة عربية جاهزة من ' + arabic.track.provider, error: '' });
    }
    // بعد Anivexa نجرب SubDL، ولا ننتقل إلى الترجمة الآلية إلا إذا لم نجد ملفاً عربياً صالحاً.
    let subdlError = '';
    if (subdlApiKey) {
      try {
        const track = await findSubDL(job.title, job.episode, { apiKey: subdlApiKey, signal });
        if (signal.aborted) return;
        if (track) {
          const found = await findUsable([track], item => download(item, signal));
          if (found.track) {
            store.putTranslation(key, { format: parseCues(found.content).format, content: found.content, origin: 'provider', provider: 'SubDL' });
            return set(job, { status: 'completed', note: 'ترجمة عربية جاهزة من SubDL', error: '' });
          }
          subdlError = found.failures.join(' | ');
        }
      } catch (error) {
        if (signal.aborted) return;
        subdlError = error.message;
      }
    }
    const source = await findUsable(rankSources(tracks), track => download(track, signal));
    if (signal.aborted) return;
    if (!source.track) {
      const failures = [...arabic.failures, ...source.failures];
      const providerErrors = [
        ...results.filter(r => r.state === 'error').map(r => `${r.provider}: ${r.message}`),
        ...(subdlError ? ['SubDL: ' + subdlError] : [])
      ];
      // فشل التنزيل أو المزودات يختلف عن عدم وجود ترجمة أصلاً.
      return set(job, failures.length
        ? { status: 'failed', error: failures.join(' | ') }
        : { status: 'no_subtitle', error: providerErrors.join(' | ') });
    }
    if (!ready()) throw Object.assign(new Error('لا يوجد محرك ترجمة: اضبط GEMINI_API_KEY أو DEEPL_API_KEY أو DASHSCOPE_API_KEY'), { code: 'auth' });
    const result = await translate(source.content, {
      apiKey, title: job.title, signal, fast, partial: job.partial || {},
      onBatch: done => set(job, { partial: done }),
      onProgress: progress => set(job, { progress })
    });
    const { engines = ['gemini'], ...file } = result;
    store.putTranslation(key, { ...file, origin: 'machine', engines, provider: source.track.provider });
    delete job.partial;
    set(job, { status: 'completed', progress: 100, note: 'ترجمة آلية: ' + engines.join(' + '), error: '' });
  }

  async function run(key, job) {
    const controller = new AbortController();
    running.set(key, controller);
    let stuck = false;
    const watchdog = setTimeout(() => { stuck = true; controller.abort(); }, jobTimeoutMs);
    const started = Date.now();
    set(job, { status: 'processing', attempts: (job.attempts || 0) + 1, progress: 0, retryAt: 0 });
    // الخطأ المؤقت يعاد لاحقاً بمهلة متزايدة، حتى maxAttempts.
    const failed = error => job.attempts < maxAttempts
      ? set(job, { status: 'pending', error, retryAt: Date.now() + retryBaseMs * 2 ** (job.attempts - 1) })
      : set(job, { status: 'failed', error });
    try {
      await process(key, job, controller.signal);
      if (stuck) failed('المهمة علقت وتجاوزت المهلة');
      else if (controller.signal.aborted && job.status === 'processing') set(job, { status: 'pending', attempts: job.attempts - 1 });
    } catch (error) {
      if (stuck) failed('المهمة علقت وتجاوزت المهلة');
      else if (controller.signal.aborted) set(job, { status: 'pending', attempts: job.attempts - 1 });
      else if (['quota', 'busy', 'auth', 'model'].includes(error.code)) {
        set(job, { status: 'pending', error: error.message, attempts: job.attempts - 1 });
        pause(error.message); // مشكلة عامة: لا فائدة من تجربة بقية الحلقات.
        if (resumeMs[error.code]) { resumeTimer = setTimeout(resume, resumeMs[error.code]); resumeTimer.unref?.(); }
      } else failed(error.message);
    } finally {
      clearTimeout(watchdog);
      job.durationMs = Date.now() - started;
      store.save();
      running.delete(key);
      schedule();
    }
  }

  function tick() {
    timer = null;
    if (data.paused || running.size >= concurrency) return;
    if (!canRun()) return schedule(); // الهاتف تحت ضغط: ننتظر.
    const waiting = Object.entries(data.jobs).filter(([key, job]) => job.status === 'pending' && !running.has(key));
    // الأولوية للحلقة التي يشاهدها المستخدم، ثم ترتيب الإضافة.
    const next = waiting.filter(([, job]) => !(job.retryAt > Date.now())).sort((a, b) => (b[1].priority || 0) - (a[1].priority || 0))[0];
    if (next) run(...next);
    if (waiting.length && running.size < concurrency) schedule();
  }
  function schedule() {
    if (!timer && !data.paused) timer = setTimeout(tick, delayMs);
  }

  return {
    pause,
    resume,
    prioritize(key) {
      const job = data.jobs[key];
      if (job?.status !== 'pending') return;
      job.priority = Date.now();
      job.retryAt = 0;
      store.save();
      schedule();
    },
    discovering: () => discovering,
    counts: () => Object.values(data.jobs).reduce((all, job) => ({ ...all, [job.status]: (all[job.status] || 0) + 1 }), { running: running.size }),
    add(anilistId, title, episodes) {
      let added = 0;
      let skipped = 0;
      for (const episode of episodes) {
        const key = jobKey(anilistId, episode);
        const job = data.jobs[key];
        if (store.hasTranslation(key) || (job && job.status !== 'failed' && job.status !== 'no_subtitle')) { skipped += 1; continue; }
        data.jobs[key] = { ...job, anilistId, title, episode, status: 'pending', error: '', attempts: 0, retryAt: 0, updatedAt: new Date().toISOString() };
        added += 1;
      }
      store.save();
      schedule();
      return { added, skipped };
    },
    retry() {
      let count = 0;
      for (const job of Object.values(data.jobs)) if (job.status === 'failed' || job.status === 'no_subtitle') { set(job, { status: 'pending', error: '', attempts: 0, retryAt: 0 }); count += 1; }
      schedule();
      return count;
    },
    stop() { clearTimeout(timer); clearTimeout(resumeTimer); timer = null; data.paused = true; for (const c of running.values()) c.abort(); },
    // إيقاف تلقائي سابق (حصة أو مفتاح) يُعاد تجربته عند تشغيل الخادم، أما اليدوي فيبقى.
    start() { if (data.paused && data.pausedReason) resume(); else schedule(); }
  };
}
