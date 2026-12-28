// تخزين الترجمات المترجمة آلياً على الجهاز (IndexedDB).
const open = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('animehub', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('subtitles');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function run(mode, action) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('subtitles', mode);
      const request = action(transaction.objectStore('subtitles'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

export const readSubtitle = key => run('readonly', store => store.get(key)).catch(() => null);
export const deleteSubtitle = key => run('readwrite', store => store.delete(key));
export const saveSubtitle = (key, value) => run('readwrite', store => store.put(value, key));
