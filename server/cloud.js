// الكاش السحابي المركزي: فهرس في Firestore وملفات في Firebase Storage.
// يعمل تحت مخزن الخادم المحلي، ولا يصل إليه التطبيق مباشرة.
import { inspectSubtitle } from './library.js';

const COLLECTION = 'subtitles';
const RANK = { archive: 3, provider: 2, machine: 1 };
const fail = (status, message) => Object.assign(new Error(message), { status });
const parseKey = key => { const [anilistId, episode] = key.split(':').map(Number); return { anilistId, episode }; };
export const docId = key => key.replace(':', '_') + '_ar';

export function createCloudCache({ db, bucket, timeoutMs = 5000, missTtlMs = 5 * 60000, now = Date.now, log = () => {} }) {
  const ref = key => db.collection(COLLECTION).doc(docId(key));
  const misses = new Map();

  // انقطاع Firebase لا يعلق طلب المستخدم.
  function limit(promise) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(fail(504, 'انتهت مهلة Firebase')), timeoutMs); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  async function head(key) {
    const snapshot = await limit(ref(key).get());
    return snapshot.exists ? snapshot.data() : null;
  }

  /** يعيد null إن لم توجد، ويرمي خطأ إن تعذر الوصول. لا ينزل الملف إن كانت النسخة هي have. */
  async function get(key, have = '') {
    if (misses.get(key) > now()) return null;
    const meta = await head(key);
    if (!meta) {
      if (misses.size >= 2000) misses.delete(misses.keys().next().value);
      misses.set(key, now() + missTtlMs);
      return null;
    }
    if (have && meta.checksum === have) return { unchanged: true, checksum: have, origin: meta.origin };
    const [bytes] = await limit(bucket.file(meta.storagePath).download());
    let file;
    try { file = inspectSubtitle(bytes); } catch {}
    if (file?.sha256 !== meta.checksum) {
      // نسخة تالفة: تُحذف حتى يحل محلها ملف سليم من المصادر.
      log('cloud', 'ملف تالف حُذف من السحابة: ' + meta.storagePath);
      await remove(key).catch(error => log('cloud', error.message));
      return null;
    }
    return {
      format: file.format, content: file.content, sha256: file.sha256, origin: meta.origin,
      provider: meta.provider || meta.source, translator: meta.translator || '', release: meta.release || '',
      title: meta.title || '', sourceFile: meta.sourceFile || '', ...(meta.engines ? { engines: meta.engines } : {}),
      importedAt: meta.updatedAt
    };
  }

  /** يرفع الملف إن كان جديداً. لا تستبدل ترجمة آلية أو آلية الجلب ملفاً رفعه المدير. */
  async function put(key, value, { createOnly = false } = {}) {
    const bytes = Buffer.from(String(value.content || ''), 'utf8');
    const file = inspectSubtitle(bytes); // يرفض الفارغ والتالف وغير العربي والأكبر من 8MB
    const { anilistId, episode } = parseKey(key);
    const origin = value.origin || 'provider';
    // الأعلى رتبة لا يُستبدل بالأدنى، ونسخة المدير الأقدم لا تمحو الأحدث.
    const protectedBy = meta => Boolean(meta) && (createOnly
      || (RANK[meta.origin] || 0) > (RANK[origin] || 0)
      || (meta.origin === 'archive' && origin === 'archive' && value.importedAt < meta.updatedAt));

    const before = await head(key);
    if (before?.checksum === file.sha256) return { skipped: 'duplicate' };
    if (protectedBy(before)) return { skipped: 'protected' };

    const storagePath = `${COLLECTION}/${anilistId}/${episode}/ar/${file.sha256}.${file.format}`;
    try {
      // ifGenerationMatch: 0 يعني "ارفع فقط إن لم يكن موجوداً"، فلا يتكرر الرفع عند التزامن.
      await limit(bucket.file(storagePath).save(bytes, {
        resumable: false, contentType: 'text/plain; charset=utf-8', preconditionOpts: { ifGenerationMatch: 0 }
      }));
    } catch (error) { if (Number(error.code) !== 412) throw error; }

    const outcome = await limit(db.runTransaction(async transaction => {
      const snapshot = await transaction.get(ref(key));
      const current = snapshot.exists ? snapshot.data() : null;
      if (current?.checksum === file.sha256) return { skipped: 'duplicate' };
      if (protectedBy(current)) return { skipped: 'protected', orphan: storagePath };
      const stamp = new Date(now()).toISOString();
      transaction.set(ref(key), {
        animeId: anilistId, episodeNumber: episode, seasonNumber: null, // كل موسم في AniList له معرف مستقل
        language: 'ar', format: file.format, storagePath, checksum: file.sha256, size: bytes.length, cues: file.cues,
        source: value.provider || origin, origin, provider: value.provider || '', translator: value.translator || '',
        release: value.release || '', title: value.title || '', sourceFile: value.sourceFile || '',
        ...(value.engines ? { engines: value.engines } : {}),
        createdAt: current?.createdAt || stamp, updatedAt: stamp
      });
      return { stored: true, orphan: current?.storagePath };
    }));
    misses.delete(key);
    if (outcome.orphan) await drop(outcome.orphan);
    return outcome.stored ? { stored: true } : { skipped: outcome.skipped };
  }

  const drop = path => limit(bucket.file(path).delete({ ignoreNotFound: true })).catch(error => log('cloud', error.message));

  async function remove(key) {
    const meta = await head(key);
    if (!meta) return;
    await limit(ref(key).delete());
    await drop(meta.storagePath);
    misses.delete(key);
  }

  async function list({ anilistId, episode, size = 100 } = {}) {
    if (anilistId && episode !== undefined) {
      const meta = await head(`${anilistId}:${episode}`);
      return meta ? [meta] : [];
    }
    const collection = db.collection(COLLECTION);
    const query = anilistId ? collection.where('animeId', '==', anilistId).limit(500) : collection.orderBy('updatedAt', 'desc').limit(size);
    const snapshot = await limit(query.get());
    const rows = snapshot.docs.map(doc => doc.data());
    return anilistId ? rows.sort((a, b) => a.episodeNumber - b.episodeNumber) : rows;
  }

  // استعلامات تجميعية: لا تقرأ كل المستندات.
  async function stats() {
    const collection = db.collection(COLLECTION);
    const count = query => limit(query.count().get()).then(s => s.data().count);
    const [files, ass, srt] = await Promise.all([count(collection), count(collection.where('format', '==', 'ass')), count(collection.where('format', '==', 'srt'))]);
    const { AggregateField } = await import('firebase-admin/firestore').catch(() => ({}));
    const bytes = AggregateField
      ? (await limit(collection.aggregate({ bytes: AggregateField.sum('size') }).get())).data().bytes
      : null;
    return { files, ass, srt, bytes };
  }

  return { head, get, put, remove, list, stats };
}

/**
 * يغلف المخزن المحلي: القراءة المحلية أولاً ثم السحابة، والكتابة والحذف يُنسخان للسحابة.
 * ما فشل بسبب انقطاع يبقى في data.cloudPending ويعاد لاحقاً.
 */
export function withCloud(store, cloud, { log = () => {} } = {}) {
  const data = store.data;
  data.cloudPending ||= {};
  const pulling = new Map();
  const generation = new Map(); // يتغير مع كل رفع أو حذف محلي.
  const queued = new Map();
  let chain = Promise.resolve();
  let seq = Date.now();

  async function send(key) {
    const entry = data.cloudPending[key];
    if (!entry) return true;
    try {
      const value = entry.action === 'delete' ? null : store.getTranslation(key);
      if (entry.action === 'delete') await cloud.remove(key);
      else if (value) await cloud.put(key, value, { createOnly: entry.action === 'sync' });
    } catch (error) {
      log('cloud', `${key}: ${error.message}`);
      if (error.status !== 400 && error.status !== 413) return false; // عطل مؤقت: يبقى في الانتظار
    }
    // إن وصلت عملية أحدث أثناء الإرسال تبقى في الانتظار.
    if (data.cloudPending[key]?.seq === entry.seq) delete data.cloudPending[key];
    store.save();
    return true;
  }
  // عمليات الكتابة بالتسلسل، ولا يتكرر المفتاح الواحد في الطابور.
  function enqueue(key) {
    if (!queued.has(key)) {
      const task = chain.then(() => { queued.delete(key); return send(key); })
        .catch(error => { log('cloud', error.message); return false; });
      queued.set(key, task);
      chain = task;
    }
    return queued.get(key);
  }
  function mark(key, action) {
    generation.set(key, (generation.get(key) || 0) + 1);
    data.cloudPending[key] = { action, seq: ++seq };
    store.save();
    return enqueue(key);
  }

  async function fetchRemote(key, have) {
    const before = generation.get(key);
    try {
      const found = await cloud.get(key, have);
      // رفع أو حذف المدير أثناء التنزيل: المحلي هو الأحدث.
      if (generation.get(key) !== before) return null;
      if (found && !found.unchanged && !store.hasTranslation(key)) store.putTranslation(key, found);
      return found;
    } catch (error) {
      log('cloud', `${key}: ${error.message}`);
      return { unavailable: true }; // تعطل Firebase لا يوقف مصادر الترجمة المعتادة.
    }
  }

  return {
    ...store,
    cloud,
    putTranslation: (key, value) => { store.putTranslation(key, value); mark(key, 'put'); },
    deleteTranslation: key => { store.deleteTranslation(key); mark(key, 'delete'); },
    /** يضمن وجود نسخة محلية إن كانت في السحابة. الطلبات المتزامنة تتشارك تنزيلاً واحداً. */
    pull(key, have = '') {
      if (store.hasTranslation(key) || data.cloudPending[key]?.action === 'delete') return Promise.resolve(null);
      const id = key + '|' + have;
      if (!pulling.has(id)) pulling.set(id, fetchRemote(key, have).finally(() => pulling.delete(id)));
      return pulling.get(id);
    },
    async retryPending() {
      // نتوقف عند أول عطل بدل تجربة كل المفاتيح على خدمة متوقفة.
      for (const key of Object.keys(data.cloudPending)) if (!await enqueue(key)) break;
    },
    syncAll() {
      for (const { key } of store.listTranslations()) data.cloudPending[key] ||= { action: 'sync', seq: ++seq };
      store.save();
      return Object.keys(data.cloudPending).length;
    },
    idle: key => (key ? queued.get(key) || Promise.resolve() : chain)
  };
}

/** يعيد null إن لم تضبط المتغيرات. لا يقرأ أي سر من المستودع. */
export async function connectFirebase(env, options = {}) {
  const bucketName = String(env.FIREBASE_STORAGE_BUCKET || '').trim();
  const keyFile = String(env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  const emulator = Boolean(env.FIRESTORE_EMULATOR_HOST);
  if (!bucketName || (!keyFile && !emulator)) return null;
  const [{ initializeApp, applicationDefault }, { getFirestore }, { getStorage }] = await Promise.all([
    import('firebase-admin/app'), import('firebase-admin/firestore'), import('firebase-admin/storage')
  ]);
  const app = initializeApp(emulator
    ? { projectId: env.GCLOUD_PROJECT || 'demo-animehub', storageBucket: bucketName }
    : { credential: applicationDefault(), storageBucket: bucketName });
  return createCloudCache({ db: getFirestore(app), bucket: getStorage(app).bucket(), ...options });
}
