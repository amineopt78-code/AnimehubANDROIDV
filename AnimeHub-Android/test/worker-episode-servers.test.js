// الـ Worker الحقيقي مع SQLite مكان D1 ومصدر مُحاكى: لا اتصال بـ AnimeWitcher.
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../../server/worker/worker.js';

const sqlite = await import('node:sqlite').catch(() => null);
const test = (name, fn) => nodeTest(name, { skip: !sqlite && 'يتطلب node:sqlite (Node 22)' }, fn);
const schema = readFileSync(new URL('../../server/worker/schema.sql', import.meta.url), 'utf8');

function d1() {
  const sql = new sqlite.DatabaseSync(':memory:');
  sql.exec(schema);
  const statement = (query, args = []) => ({
    bind: (...next) => statement(query, next),
    first: async () => sql.prepare(query).get(...args) || null,
    all: async () => ({ results: sql.prepare(query).all(...args) }),
    run: async () => sql.prepare(query).run(...args),
    exec: () => sql.prepare(query).run(...args)
  });
  return { sql, DB: { prepare: query => statement(query), batch: async list => list.map(s => s.exec()) } };
}

const server = entry => {
  const [name, link, quality = '1080p', extra = {}] = Array.isArray(entry) ? entry : [entry, 'https://example.com/' + entry];
  return { mapValue: { fields: { name: { stringValue: name }, quality: { stringValue: quality }, link: { stringValue: link }, ...Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, { stringValue: value }])) } } };
};

async function withSource({ algolia = 200, servers = ['PD', 'MF', 'MF2'], legacyServers = [] }, run) {
  const real = globalThis.fetch, logs = [console.log, console.error];
  const state = { calls: 0, servers, legacyServers };
  console.log = console.error = () => {};
  globalThis.fetch = async input => {
    state.calls++;
    const url = new URL(input);
    if (url.hostname.endsWith('.algolia.net')) return Response.json({ hits: [{ objectID: 'Sample', name: 'Sample' }] }, { status: algolia });
    const path = decodeURIComponent(url.pathname.split('/documents/')[1]);
    if (path.endsWith('/summery')) return Response.json({ fields: { episodes: { arrayValue: { values: [{ mapValue: { fields: { doc_id: { stringValue: 'e1' }, number: { integerValue: '1' } } } }] } } } });
    if (path.endsWith('/all_servers')) return Response.json({ fields: { servers: { arrayValue: { values: state.servers.map(server) } } } });
    if (path.endsWith('/servers')) return Response.json({ documents: state.legacyServers.map(server) });
    return Response.json({});
  };
  try { await run(state); } finally { globalThis.fetch = real; [console.log, console.error] = logs; }
}
const get = async (env, episode = 1) => (await worker.fetch(new Request(`https://w/v1/episode-servers/5/${episode}?titles=%5B%22Sample%22%5D`), env)).json();

test('servers are stored in D1 and the second read does not call the source', () => withSource({}, async state => {
  const env = d1();
  assert.deepEqual((await get(env)).items.map(x => x.serverType), ['PD', 'MF', 'MF2']);
  const calls = state.calls;
  assert.equal((await get(env)).cached, true);
  assert.equal(state.calls, calls);
}));

test('GoFile, StreamWish and VidHide are recognized by their verified page host', () => withSource({
  servers: [
    ['MG', 'https://gofile.io/d/abc123'],
    ['SF', 'https://streamwish.fun/e/episode'],
    ['ST', 'https://vidhidepro.com/v/episode'],
    ['OTHER', 'https://unrelated.example/video']
  ]
}, async () => {
  const data = await get(d1());
  assert.deepEqual(data.items.map(x => x.serverType), ['GOFILE', 'STREAMWISH', 'VIDHIDE']);
  assert.deepEqual(data.items.map(x => x.originalUrl), [
    'https://gofile.io/d/abc123',
    'https://streamwish.fun/e/episode',
    'https://vidhidepro.com/v/episode'
  ]);
}));

test('Witcher short labels SF and ST are recognized even when their URLs use alternate domains', () => withSource({
  servers: [
    ['SF', 'https://streamwish.to/e/episode'],
    ['ST', 'https://vidhide.com/v/episode'],
    ['GF', 'https://gofile.io/d/abc123']
  ]
}, async () => {
  const data = await get(d1());
  assert.deepEqual(data.items.map(x => x.serverType), ['STREAMWISH', 'VIDHIDE', 'GOFILE']);
}));


test('FireStream URLs are preserved as StreamWish-compatible sources for AZ Player', () => withSource({
  servers: [
    ['SF', 'https://firestream.to/d/labelled123'],
    ['UNKNOWN', 'https://firestream.to/e/detected456'],
    ['FIRESTREAM', 'https://firestream.to/d/labelled789']
  ]
}, async () => {
  const data = await get(d1());
  assert.deepEqual(data.items.map(x => x.serverType), ['STREAMWISH', 'STREAMWISH', 'STREAMWISH']);
  assert.deepEqual(data.items.map(x => x.originalUrl), [
    'https://firestream.to/d/labelled123',
    'https://firestream.to/e/detected456',
    'https://firestream.to/d/labelled789'
  ]);
}));

test('new providers are detected from original_link and direct_link fields', () => withSource({
  servers: [
    ['MG', 'https://redirect.example/gofile/wrapper', '1080p', { original_link: 'https://gofile.io/d/real-file' }],
    ['SF', 'https://redirect.example/stream/wrapper', '720p', { direct_link: 'https://streamwish.to/e/real-episode' }]
  ]
}, async () => {
  const data = await get(d1());
  assert.deepEqual(data.items.map(x => [x.serverType, x.originalUrl]), [
    ['GOFILE', 'https://gofile.io/d/real-file'],
    ['STREAMWISH', 'https://streamwish.to/e/real-episode']
  ]);
}));

test('SF and ST labelled redirect/wrapper links remain visible when provider host is not in the URL', () => withSource({
  servers: [
    ['SF', 'https://redirect.example/not-streamwish'],
    ['ST', 'https://unrelated.example/not-vidhide'],
    ['SF', 'https://redirect.example/wrapper', '720p', { original_link: 'https://streamwish.to/e/real-episode' }],
    ['ST', 'https://redirect.example/wrapper', '1080p', { direct_link: 'https://vidhidepro.com/v/real-episode' }]
  ]
}, async () => {
  const data = await get(d1());
  assert.deepEqual(data.items.map(x => [x.serverType, x.originalUrl]), [
    ['STREAMWISH', 'https://redirect.example/not-streamwish'],
    ['VIDHIDE', 'https://unrelated.example/not-vidhide'],
    ['STREAMWISH', 'https://streamwish.to/e/real-episode'],
    ['VIDHIDE', 'https://vidhidepro.com/v/real-episode']
  ]);
}));


test('legacy StreamWish and VidHide are merged even when modern servers already contain PD/MF', () => withSource({
  servers: ['PD', 'MF', 'MF2'],
  legacyServers: [
    ['SF', 'https://streamwish.fun/e/episode'],
    ['ST', 'https://vidhidepro.com/v/episode']
  ]
}, async () => {
  const data = await get(d1());
  assert.deepEqual(data.items.map(x => x.serverType), ['PD', 'MF', 'MF2', 'STREAMWISH', 'VIDHIDE']);
}));

test('stale episode cache is refreshed after 30 seconds to discover added servers', () => withSource({}, async state => {
  const env = d1();
  assert.equal((await get(env)).items.length, 3);
  env.sql.prepare('UPDATE episode_server_fetches SET checked_at = ? WHERE anime_id = 5 AND episode_number = 1')
    .run(new Date(Date.now() - 31000).toISOString());
  state.servers = [...state.servers, ['SF', 'https://streamwish.fun/e/new-episode']];
  const refreshed = await get(env);
  assert.equal(refreshed.cached, false);
  assert.equal(refreshed.items.length, 4);
  assert.equal(refreshed.items.at(-1).serverType, 'STREAMWISH');
}));

test('host-based StreamWish and VidHide detection works without recognized source labels', () => withSource({
  servers: [
    ['UNKNOWN', 'https://www.streamwish.fun/e/episode'],
    ['UNKNOWN', 'https://vidhide.net/v/episode']
  ]
}, async () => {
  const data = await get(d1());
  assert.deepEqual(data.items.map(x => x.serverType), ['STREAMWISH', 'VIDHIDE']);
}));

test('MG is accepted as a GoFile alias for redirect wrapper links', () => withSource({
  servers: [['MG', 'https://redirect.example/gofile/abc123']]
}, async () => {
  const data = await get(d1());
  assert.deepEqual(data.items.map(x => x.serverType), ['GOFILE']);
}));

test('an empty result is not cached, including an old empty marker', () => withSource({ servers: ['OTHER'] }, async state => {
  const env = d1();
  env.sql.prepare('INSERT INTO episode_server_fetches VALUES (5, 1, ?, ?, ?)').run('', '', new Date().toISOString());
  assert.equal((await get(env)).code, 'NAME_MISMATCH');
  state.servers = ['PD'];
  assert.equal((await get(env)).items.length, 1);
}));

test('each failure reports its own stage', async () => {
  await withSource({ algolia: 500 }, async () => assert.equal((await get(d1())).code, 'ALGOLIA_FAILED'));
  await withSource({}, async () => assert.equal((await get(d1(), 9)).code, 'EPISODE_NOT_FOUND'));
  await withSource({ servers: [] }, async () => assert.equal((await get(d1())).code, 'NO_SERVERS'));
});

test('a D1 failure still returns the fetched servers', () => withSource({}, async () => {
  const env = { DB: { prepare: () => { throw new Error('D1 down'); } } };
  const data = await get(env);
  assert.equal(data.code, 'D1_FAILED');
  assert.equal(data.items.length, 3);
}));


test('refresh=1 bypasses a fresh D1 snapshot and stores newly added providers', () => withSource({}, async state => {
  const env = d1();
  assert.equal((await get(env)).items.length, 3);
  const before = state.calls;
  state.servers = [...state.servers, ['MG', 'https://gofile.io/d/new-file']];
  const response = await worker.fetch(new Request('https://w/v1/episode-servers/5/1?refresh=1&titles=%5B%22Sample%22%5D'), env);
  const refreshed = await response.json();
  assert.equal(refreshed.cached, false);
  assert.equal(refreshed.items.length, 4);
  assert.equal(refreshed.items.at(-1).serverType, 'GOFILE');
  assert.ok(state.calls > before);
  assert.equal((await get(env)).cached, true);
}));

test('Anime4up MegaMax links are persisted independently in D1 with their playback Referer', async () => {
  const env = d1();
  env.CACHE_API_KEY = 'test-cache-key';
  const endpoint = 'https://w/v1/anime4up-servers/5/1';
  const items = [
    { quality: '1080p', originalUrl: 'https://cdn.megamax.example/video/master.m3u8', resolvedUrl: 'https://cdn.megamax.example/video/master.m3u8', referer: 'https://megamax.example/e/abc' },
    { quality: '720p', originalUrl: 'https://cdn.megamax.example/video/720.m3u8', resolvedUrl: 'https://cdn.megamax.example/video/720.m3u8', referer: 'https://megamax.example/e/abc' }
  ];
  const saved = await worker.fetch(new Request(endpoint, {
    method: 'POST', headers: { Authorization: 'Bearer test-cache-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceEpisodeUrl: 'https://animee4up.com/episode/sample/', items })
  }), env);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).stored, 2);
  const read = await worker.fetch(new Request(endpoint, { headers: { Authorization: 'Bearer test-cache-key' } }), env);
  const data = await read.json();
  assert.equal(read.status, 200);
  assert.equal(data.items.length, 2);
  assert.equal(data.items[0].referer, 'https://megamax.example/e/abc');
  assert.equal(data.items[0].resolvedUrl, data.items[0].originalUrl);
  const denied = await worker.fetch(new Request(endpoint), env);
  assert.equal(denied.status, 401);
});
