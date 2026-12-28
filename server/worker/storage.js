// مزود تخزين الملفات. لإضافة مزود جديد يكفي put/get/remove بالشكل نفسه.
const fail = (status, message) => Object.assign(new Error(message), { status });
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

export function r2Storage(bucket) {
  return {
    name: 'r2',
    defaultLimit: 8e9, // من 10GB المجانية
    maxFile: 8 * 1024 * 1024,
    encode: async bytes => bytes,
    put: (path, data) => bucket.put(path, data),
    get: async path => { const object = await bucket.get(path); return object ? new Uint8Array(await object.arrayBuffer()) : null; },
    remove: path => bucket.delete(path)
  };
}

export function d1Storage(db) {
  return {
    name: 'd1',
    defaultLimit: 4e8, // من 500MB المجانية للقاعدة الواحدة
    maxFile: 8 * 1024 * 1024,
    async encode(bytes) {
      const data = await pipe(bytes, new CompressionStream('gzip'));
      if (data.length > 1_900_000) throw fail(413, 'الملف أكبر من حد صف D1 بعد الضغط');
      return data;
    },
    put: (path, data) => db.prepare('INSERT OR REPLACE INTO files (path, bytes) VALUES (?, ?)').bind(path, data.slice().buffer).run(),
    async get(path) {
      const row = await db.prepare('SELECT bytes FROM files WHERE path = ?').bind(path).first();
      return row ? pipe(new Uint8Array(row.bytes), new DecompressionStream('gzip')) : null;
    },
    remove: path => db.prepare('DELETE FROM files WHERE path = ?').bind(path).run()
  };
}

// وجود ربط R2 باسم BUCKET يختار R2، وإلا تُحفظ الملفات في D1.
export const createStorage = env => (env.BUCKET ? r2Storage(env.BUCKET) : d1Storage(env.DB));
