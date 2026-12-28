// يدير المحركات: الأساسي والاحتياطي، التوازي المحدود، إعادة المحاولة، والإيقاف المؤقت للمحرك المتعثر.
import { parseCues } from '../AnimeHub-Android/src/translate.js';
import { classify } from './engines.js';

const PERMANENT = { auth: 'المفتاح مرفوض أو الحساب غير مؤهل', quota: 'انتهت الحصة', config: 'النموذج أو العنوان غير متاح' };
const DEFAULTS = { mode: 'failover', order: ['gemini', 'deepl', 'qwen'], disabled: [], parallel: {}, terms: [] };

export function createOrchestrator(engines, { settings = {}, onSettings = () => {}, retryMs = 2000, cooldownMs = 60000, blockMs = 3600000, log = () => {} } = {}) {
  let config = { ...DEFAULTS, ...settings };
  const state = Object.fromEntries(engines.map(e => [e.name, { calls: 0, failures: 0, characters: 0, averageMs: null, blockedUntil: 0, lastError: '', strikes: 0 }]));

  const active = () => config.order.map(name => engines.find(e => e.name === name))
    .filter(e => e && e.configured && !config.disabled.includes(e.name));
  const usable = () => active().filter(e => state[e.name].blockedUntil <= Date.now());

  function record(engine, ms, lines, error) {
    const s = state[engine.name];
    s.calls += 1;
    if (!error) {
      s.averageMs = Math.round(s.averageMs === null ? ms : s.averageMs * 0.7 + ms * 0.3);
      s.characters += lines.join('').length;
      s.strikes = 0;
      return;
    }
    const kind = classify(error);
    s.failures += 1;
    s.lastError = PERMANENT[kind] || `${kind}: ${error.message}`;
    log(engine.name, s.lastError);
    if (PERMANENT[kind]) s.blockedUntil = Date.now() + blockMs;
    else if (kind === 'rate') s.blockedUntil = Date.now() + Math.min(cooldownMs, (error.retryAfter || 10) * 1000);
    else if (['busy', 'network', 'timeout'].includes(kind) && ++s.strikes >= 3) { s.blockedUntil = Date.now() + cooldownMs; s.strikes = 0; }
  }

  const wait = (ms, signal) => new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

  async function translate(content, { title = '', signal, onProgress = () => {}, partial = {}, onBatch = () => {} } = {}) {
    const parsed = parseCues(content);
    if (!parsed.cues.length) throw new Error('لا يوجد نص للترجمة في هذا الملف');
    const unique = [...new Set(parsed.cues.map(cue => cue.text))];
    const done = new Map(Object.entries(partial).filter(([line]) => unique.includes(line)));
    const pending = unique.filter(line => !done.has(line));
    const attempts = new Map();
    const used = new Set();
    let lastKind = '';
    let failed = 0;
    const report = () => onProgress(Math.round(done.size / unique.length * 100));
    report();

    // كل محرك يأخذ من القائمة المشتركة بحجمه، فالأسرع ينجز أكثر.
    const take = (engine, size) => {
      const lines = [];
      let chars = 0;
      for (let i = 0; i < pending.length && lines.length < size;) {
        const tried = attempts.get(pending[i])?.[engine.name] || 0;
        if (tried >= (engine.tries || 2)) { i += 1; continue; }
        if (lines.length && chars + pending[i].length > engine.maxChars) break;
        chars += pending[i].length;
        lines.push(...pending.splice(i, 1));
      }
      return lines;
    };

    async function worker(engine) {
      while (pending.length && !signal?.aborted && state[engine.name].blockedUntil <= Date.now()) {
        // بعد فشل تنسيق نصغر الدفعة حتى لا يعطل سطر واحد البقية.
        const retried = attempts.get(pending[0])?.[engine.name];
        const lines = take(engine, retried ? Math.ceil(engine.batchSize / 4) : engine.batchSize);
        if (!lines.length) return;
        const started = Date.now();
        try {
          const result = await engine.translate(lines, { title, signal, timeoutMs: engine.timeoutMs, terms: config.terms });
          record(engine, Date.now() - started, lines);
          lines.forEach((line, i) => done.set(line, result[i]));
          used.add(engine.name);
          await onBatch(Object.fromEntries(done));
          report();
        } catch (error) {
          if (signal?.aborted) { pending.unshift(...lines); return; }
          lastKind = classify(error);
          record(engine, Date.now() - started, lines, error);
          let count = 0;
          for (const line of lines) {
            const tries = attempts.get(line) || {};
            tries[engine.name] = (tries[engine.name] || 0) + (PERMANENT[lastKind] ? engine.tries || 2 : 1);
            attempts.set(line, tries);
            count = Math.max(count, tries[engine.name]);
          }
          pending.unshift(...lines);
          if (!PERMANENT[lastKind]) await wait(retryMs * 2 ** (count - 1), signal);
          if (count >= (engine.tries || 2)) return; // ننتقل إلى المحرك التالي.
        }
      }
    }

    const workers = engine => Array.from({ length: Math.min(6, Math.max(1, config.parallel[engine.name] || engine.parallel)) }, () => worker(engine));
    let list = usable();
    if (!list.length) throw noEngine();
    for (let round = 0; round < 4 && pending.length && !signal?.aborted; round += 1) {
      if (round) {
        // إن كان الإيقاف قصيراً (حد الدقيقة) ننتظره بدل إفشال الحلقة.
        const delay = Math.min(...active().map(e => state[e.name].blockedUntil)) - Date.now();
        if (delay > cooldownMs) break;
        await wait(Math.max(0, delay), signal);
        attempts.clear();
        list = usable();
      }
      if (config.mode === 'balance') await Promise.all(list.flatMap(workers));
      for (const engine of list) {
        if (!pending.length || signal?.aborted) break;
        await Promise.all(workers(engine));
      }
      // لا نكرر الجولة إلا إذا كان السبب إيقافاً مؤقتاً.
      if (usable().length === list.length) break;
    }
    if (signal?.aborted) throw new Error('أُلغيت الترجمة');
    failed = pending.length;
    if (failed) {
      if (!usable().length) throw noEngine(lastKind);
      throw Object.assign(new Error(`تعذرت ترجمة ${failed} من ${unique.length} سطراً. المكتمل محفوظ`), { code: 'failed' });
    }
    const output = parsed.build(parsed.cues.map(cue => done.get(cue.text)));
    verify(parsed, output);
    return { format: parsed.format, content: output, engines: [...used] };
  }

  function noEngine(kind) {
    const list = active();
    if (!list.length) return Object.assign(new Error('لا يوجد محرك ترجمة مضبوط ومفعل'), { code: 'auth' });
    const kinds = list.map(e => state[e.name].lastError).filter(Boolean).join(' | ');
    const code = kind === 'auth' || kind === 'config' ? 'auth' : kind === 'quota' || kind === 'rate' ? 'quota' : 'busy';
    return Object.assign(new Error('كل محركات الترجمة متوقفة مؤقتاً. ' + kinds), { code });
  }

  /** الملف الناتج يجب أن يطابق الأصل في عدد الأسطر والتوقيتات. */
  function verify(source, output) {
    const result = parseCues(output);
    const times = parsed => parsed.cues.map(cue => parsed.format === 'ass' ? cue.prefix.split(',').slice(1, 3).join() : cue.prefix.split('\n').find(l => l.includes('-->'))).join('|');
    if (result.format !== source.format || times(result) !== times(source)) throw Object.assign(new Error('الملف المترجم لا يطابق توقيت الأصل ولم يُحفظ'), { code: 'failed' });
  }

  return {
    translate,
    ready: () => active().length > 0,
    status: () => engines.map(e => ({
      name: e.name, label: e.label, configured: e.configured, enabled: !config.disabled.includes(e.name),
      parallel: config.parallel[e.name] || e.parallel, ...state[e.name],
      retryInMs: Math.max(0, state[e.name].blockedUntil - Date.now()), strikes: undefined,
      available: e.configured && !config.disabled.includes(e.name) && state[e.name].blockedUntil <= Date.now()
    })),
    settings: () => config,
    setCredentials(changes = {}) {
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('بيانات المفاتيح غير صالحة');
      const allowed = new Set(['gemini', 'deepl', 'qwen']);
      const entries = Object.entries(changes);
      for (const [name, value] of entries) {
        if (!allowed.has(name)) throw new Error('محرك غير معروف: ' + name);
        if (value !== null && typeof value !== 'string') throw new Error('قيمة المفتاح غير صالحة');
        if (typeof value === 'string' && (value.length > 512 || [...value.trim()].some(char => char.charCodeAt(0) < 33 || char.charCodeAt(0) > 126))) throw new Error('صيغة المفتاح غير صالحة');
        if (!engines.find(item => item.name === name)?.setApiKey) throw new Error('إدارة مفاتيح هذا المحرك غير متاحة');
      }
      for (const [name, value] of entries) {
        engines.find(item => item.name === name).setApiKey(value);
        state[name].blockedUntil = 0;
        state[name].lastError = '';
        state[name].strikes = 0;
      }
      return engines.map(engine => ({ name: engine.name, configured: Boolean(engine.configured) }));
    },
    update(changes = {}) {
      const names = engines.map(e => e.name);
      const next = { ...config };
      if (['failover', 'balance'].includes(changes.mode)) next.mode = changes.mode;
      if (Array.isArray(changes.order)) next.order = [...new Set([...changes.order.filter(n => names.includes(n)), ...names])];
      if (Array.isArray(changes.disabled)) next.disabled = changes.disabled.filter(n => names.includes(n));
      if (changes.parallel && typeof changes.parallel === 'object') {
        next.parallel = Object.fromEntries(names.map(n => [n, Math.min(6, Math.max(1, Math.round(Number(changes.parallel[n]) || 0)))]).filter(([n]) => Number(changes.parallel[n])));
      }
      if (Array.isArray(changes.terms)) {
        next.terms = changes.terms.filter(t => t?.source && t?.target).slice(0, 100)
          .map(t => ({ source: String(t.source).slice(0, 80), target: String(t.target).slice(0, 80) }));
      }
      config = next;
      for (const s of Object.values(state)) s.blockedUntil = 0;
      onSettings(config);
      return config;
    },
    /** فحص حقيقي بسطر واحد لكل محرك مضبوط. */
    async test() {
      const results = [];
      for (const engine of engines) {
        if (!engine.configured) { results.push({ name: engine.name, ok: false, message: 'المفتاح غير مضبوط' }); continue; }
        const started = Date.now();
        try {
          const usage = engine.usage ? await engine.usage() : null;
          if (usage && usage.used >= usage.limit) throw Object.assign(new Error('انتهت الحصة'), { kind: 'quota' });
          const [line] = await engine.translate(['Hello.'], { title: 'test', timeoutMs: 20000 });
          state[engine.name].blockedUntil = 0;
          state[engine.name].lastError = '';
          results.push({ name: engine.name, ok: true, ms: Date.now() - started, message: line, usage });
        } catch (error) {
          record(engine, Date.now() - started, [], error);
          results.push({ name: engine.name, ok: false, message: state[engine.name].lastError });
        }
      }
      return results;
    }
  };
}
