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

test('stale episode cache is refreshed after 24 hours to discover added servers', () => withSource({}, async state => {
  const env = d1();
  assert.equal((await get(env)).items.length, 3);
  env.sql.prepare('UPDATE episode_server_fetches SET checked_at = ? WHERE anime_id = 5 AND episode_number = 1')
    .run(new Date(Date.now() - 24 * 60 * 60 * 1000 - 1000).toISOString());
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
  // AZ Shield policy is independently readable and disabled; only the episode cache fails.
  const env = { DB: { prepare: query => {
    if (query.includes('az_shield_policy')) return { first: async () => ({ enabled: 0, emergency_disabled: 0, minimum_version: '', policy_json: '{}' }) };
    throw new Error('D1 down');
  } } };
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

test('Anime4up is fetched by Worker, persisted in D1, and served from its 24h cache without public writes', async () => {
  const env = d1();
  const realFetch = globalThis.fetch;
  let calls = 0, play = 'https://megamax.example/e/abc';
  globalThis.fetch = async (input, init = {}) => {
    calls++;
    const url = new URL(input);
    if (url.hostname === 'animee4up.com' && url.searchParams.has('s')) {
      return new Response('<div class="anime-card-title"><a href="https:\/\/animee4up.com\/anime\/sample\/">Sample</a></div>', { status: 200 });
    }
    if (url.hostname === 'animee4up.com' && url.pathname === '/anime/sample/') {
      return new Response('<h1>Sample</h1><div id="episodesList"><a href="https://animee4up.com/episode/sample-1/">الحلقة 1</a></div>', { status: 200 });
    }
    if (url.hostname === 'animee4up.com' && url.pathname === '/episode/sample-1/' && init.method !== 'POST') {
      return new Response('<div id="ep-comments" data-ep="777"></div><li data-watch="token"><span class="watch-server-name">MegaMax</span></li>', { status: 200 });
    }
    if (url.hostname === 'animee4up.com' && url.searchParams.get('a4sl_media') === '1' && init.method === 'POST') {
      return Response.json({ play });
    }
    return new Response('', { status: 404 });
  };
  try {
    const endpoint = 'https://w/v1/anime4up-servers/5/1?titles=Sample';
    const first = await worker.fetch(new Request(endpoint), env);
    const data = await first.json();
    assert.equal(first.status, 200, JSON.stringify(data));
    assert.equal(data.cached, false);
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].label, 'MegaMax');
    assert.equal(data.items[0].originalUrl, play);
    const callsAfterFetch = calls;
    const second = await worker.fetch(new Request(endpoint), env);
    const cached = await second.json();
    assert.equal(cached.cached, true);
    assert.equal(cached.items[0].originalUrl, play);
    assert.equal(calls, callsAfterFetch, 'fresh D1 cache must avoid all source requests');
    assert.equal(env.sql.prepare('SELECT COUNT(*) AS n FROM anime4up_episode_servers_archive').get().n, 1, 'successful extraction is copied to permanent archive');

    env.sql.prepare("UPDATE anime4up_episode_servers SET updated_at = ? WHERE anime_id = 5 AND episode_number = 1 AND quality = '__CHECKED__'")
      .run(new Date(Date.now() - 24 * 60 * 60 * 1000 - 1000).toISOString());
    const savedFetch = globalThis.fetch;
    globalThis.fetch = async () => { calls++; throw new Error('Anime4up offline'); };
    const stale = await (await worker.fetch(new Request(endpoint), env)).json();
    assert.equal(stale.stale, true);
    assert.equal(stale.items[0].originalUrl, play, 'expired D1 cache is served stale when Anime4up is offline');
    assert.equal(env.sql.prepare('SELECT COUNT(*) AS n FROM anime4up_episode_servers_archive').get().n, 1, 'refresh failure never deletes the permanent copy');

    // Simulate loss of the hot-cache rows: the permanent archive still serves the last good server.
    env.sql.prepare('DELETE FROM anime4up_episode_servers WHERE anime_id = 5 AND episode_number = 1').run();
    const archived = await (await worker.fetch(new Request(endpoint), env)).json();
    assert.equal(archived.stale, true);
    assert.equal(archived.items[0].originalUrl, play, 'archive fallback works without hot-cache rows');
    globalThis.fetch = savedFetch;

    play = 'https://voe.sx/e/new-link';
    const refreshed = await (await worker.fetch(new Request(endpoint), env)).json();
    assert.equal(refreshed.cached, false);
    assert.equal(refreshed.items[0].originalUrl, play);
    assert.equal(env.sql.prepare('SELECT original_url FROM anime4up_episode_servers_archive WHERE anime_id=5 AND episode_number=1 AND quality=?').get('MegaMax').original_url, play, 'successful refresh updates the permanent latest-known-good copy');
    assert.ok(calls > callsAfterFetch, 'expired cache must fetch Anime4up again');

    const denied = await worker.fetch(new Request('https://w/v1/anime4up-servers/5/1', { method: 'POST' }), env);
    assert.equal(denied.status, 403, 'APK/public clients cannot write to D1');
  } finally {
    globalThis.fetch = realFetch;
  }
});
