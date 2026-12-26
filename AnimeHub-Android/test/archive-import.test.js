import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../../server/store.js';
import { createQueue } from '../../server/queue.js';
import { createApp } from '../../server/server.js';

const dir = () => mkdtempSync(join(tmpdir(), 'ah-import-'));

test('استيراد ترجمة عربية من لوحة الإدارة يحفظها مركزياً ويرفض التكرار', async () => {
  const store = createStore(dir());
  const queue = createQueue(store, { delayMs: 60000 });
  const app = createApp({ store, queue, adminToken: 'secret' });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  const content = '1\\n00:00:01,000 --> 00:00:02,000\\nمرحباً بك في الحلقة\\n';
  const body = {
    anilistId: 813, episode: 3, fileName: 'Anime.E03.srt',
    provider: 'Mirai Anime',
    contentBase64: Buffer.from(content).toString('base64')
  };
  const call = async payload => {
    const response = await fetch(base + '/api/admin/import', {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    const first = await call(body);
    assert.equal(first.status, 200);
    assert.equal(first.body.added, true);
    assert.equal(store.getTranslation('813:3').origin, 'archive');
    assert.match(store.getTranslation('813:3').content, /مرحباً/);
    const duplicate = await call(body);
    assert.equal(duplicate.body.skipped, true);
    const invalid = await call({ ...body, episode: 4, contentBase64: Buffer.from('1\\n00:00:01,000 --> 00:00:02,000\\nHello\\n').toString('base64') });
    assert.equal(invalid.status, 400);
  } finally {
    queue.stop();
    await new Promise(resolve => app.close(resolve));
  }
});
