// محركات الترجمة الثلاثة. كل محرك: translate(lines) ويعيد مصفوفة بنفس الطول والترتيب.
import { fetchJson } from '../AnimeHub-Android/src/net.js';
import { geminiCall, geminiModels } from '../AnimeHub-Android/src/translate.js';

const validKey = key => /^[\x21-\x7e]+$/.test(key || '');
const fail = (kind, message, extra) => Object.assign(new Error(message), { kind, ...extra });

/** يصنف الخطأ: config/auth/quota دائمة، rate/busy/network/timeout مؤقتة، format/invalid تخص هذه الدفعة. */
export function classify(error) {
  if (error.kind) return error.kind;
  const status = error.status;
  if (error.name === 'TimeoutError') return 'timeout';
  // 456 (DeepL) ورموز Alibaba تعني انتهاء الرصيد. أما 429 فحد مؤقت.
  const body = String(error.body || '');
  // Google may return HTTP 429 for both short rate limits and exhausted daily quotas.
  if (status === 456 || /AllocationQuota|FreeTierOnly|Arrearage|GenerateRequestsPerDay|GenerateContentRequestsPerDay|PerDayPerProject|requests_per_day|tokens_per_day/i.test(body)) return 'quota';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate';
  if (status === 404) return 'config';
  if (status >= 500) return 'busy';
  if (status === 400 || status === 413) return /api.?key/i.test(error.body || '') ? 'auth' : 'invalid';
  if (status === 200 || error instanceof SyntaxError || /ناقص|غير متوقع/.test(error.message)) return 'format';
  return 'network';
}

export function geminiEngine({ apiKey, fast = false, call = geminiCall, sleep = defaultSleep, rateLimitRetries = 2 } = {}) {
  const models = geminiModels(fast);
  let model = 0;
  let currentKey = validKey(apiKey) ? apiKey : '';
  return {
    name: 'gemini', label: 'Google Gemini', get configured() { return validKey(currentKey); },
    setApiKey(value) {
      const key = value == null ? '' : String(value).trim();
      if (key && !validKey(key)) throw new Error('صيغة مفتاح Gemini غير صالحة');
      currentKey = key;
    },
    batchSize: 80, maxChars: 12000, parallel: 3, timeoutMs: 75000, tries: 4,
    async translate(lines, options = {}) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await call(lines, { ...options, apiKey: currentKey, model: models[model] });
        } catch (error) {
          const kind = classify(error);
          if (kind === 'rate' && attempt < rateLimitRetries) {
            const hintedMs = Number(error.retryAfter) * 1000;
            const delay = Math.min(60000, Math.max(250, hintedMs || 2000 * (2 ** attempt)));
            await sleep(delay, options.signal);
            if (options.signal?.aborted) throw new Error('أُلغيت الترجمة');
            continue;
          }
          // لا نبدّل النموذج بسبب حدّ مؤقت أو مفتاح مرفوض؛ نسمح للمنسق بالانتقال إلى الاحتياطي.
          if (!['auth', 'invalid', 'rate', 'quota'].includes(kind)) model = (model + 1) % models.length;
          throw error;
        }
      }
    }
  };
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('أُلغيت الترجمة'));
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(); };
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(new Error('أُلغيت الترجمة')); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function deeplEngine({ apiKey } = {}) {
  let currentKey = validKey(apiKey) ? apiKey : '';
  const base = () => currentKey.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
  const headers = () => ({ Authorization: 'DeepL-Auth-Key ' + currentKey, 'Content-Type': 'application/json' });
  return {
    name: 'deepl', label: 'DeepL', get configured() { return validKey(currentKey); },
    setApiKey(value) {
      const key = value == null ? '' : String(value).trim();
      if (key && !validKey(key)) throw new Error('صيغة مفتاح DeepL غير صالحة');
      currentKey = key;
    },
    batchSize: 50, maxChars: 30000, parallel: 3, timeoutMs: 30000,
    async translate(lines, { title, signal, timeoutMs, terms = [] }) {
      const data = await fetchJson(base() + '/v2/translate', {
        method: 'POST', headers: headers(), signal, timeoutMs,
        body: JSON.stringify({
          text: lines, target_lang: 'AR', preserve_formatting: true, split_sentences: 'nonewlines',
          context: `Dialogue from the anime "${title}". ` + terms.map(t => `${t.source} = ${t.target}`).join('; ')
        })
      });
      const result = data.translations?.map(t => t.text);
      if (result?.length !== lines.length) throw fail('format', 'رد DeepL ناقص');
      return result;
    },
    /** يتحقق من صلاحية الحساب والحصة المتبقية. */
    async usage(signal) {
      const data = await fetchJson(base() + '/v2/usage', { headers: headers(), signal, timeoutMs: 10000 });
      return { used: data.character_count, limit: data.character_limit };
    }
  };
}

export function qwenEngine({ apiKey, baseUrl = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', model = 'qwen-mt-flash' } = {}) {
  let currentKey = validKey(apiKey) ? apiKey : '';
  return {
    name: 'qwen', label: 'Alibaba Qwen-MT', get configured() { return validKey(currentKey); },
    setApiKey(value) {
      const key = value == null ? '' : String(value).trim();
      if (key && !validKey(key)) throw new Error('صيغة مفتاح Qwen غير صالحة');
      currentKey = key;
    },
    batchSize: 25, maxChars: 4000, parallel: 2, timeoutMs: 45000,
    // Qwen-MT يقبل رسالة واحدة فقط، لذا نرقم الأسطر ثم نتحقق أنها عادت كلها.
    async translate(lines, { signal, timeoutMs, terms = [] }) {
      const content = lines.map((line, i) => `[${i + 1}] ${line.replace(/\n/g, ' ⏎ ')}`).join('\n');
      const options = { source_lang: 'auto', target_lang: 'Arabic', domains: 'Anime dialogue subtitles. Natural, concise spoken style in Modern Standard Arabic.' };
      if (terms.length) options.terms = terms;
      const data = await fetchJson(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST', signal, timeoutMs,
        headers: { Authorization: 'Bearer ' + currentKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content }], translation_options: options })
      });
      const found = new Map();
      for (const match of String(data.choices?.[0]?.message?.content || '').matchAll(/^\s*\[(\d+)\]\s*(.+)$/gm)) {
        found.set(Number(match[1]), match[2].replace(/\s*⏎\s*/g, '\n').trim());
      }
      const result = lines.map((_, i) => found.get(i + 1));
      if (found.size !== lines.length || result.some(line => !line)) throw fail('format', 'رد Qwen-MT ناقص');
      return result;
    }
  };
}
