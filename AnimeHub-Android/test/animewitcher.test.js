import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePixeldrain, parseSupportedServers, resolveMediaFire, createAnimeWitcherSource } from '../../server/animewitcher.js';

const doc = (name, link, quality = '1080p') => ({ mapValue: { fields: {
  name: { stringValue: name }, link: { stringValue: link }, quality: { stringValue: quality }
} } });

test('Pixeldrain /u links become API file URLs without rewriting other HTTPS links', () => {
  assert.equal(normalizePixeldrain('https://pixeldrain.com/u/AbC_123'), 'https://pixeldrain.com/api/file/AbC_123');
  assert.equal(normalizePixeldrain('https://pixeldrain.com/api/file/AbC_123'), 'https://pixeldrain.com/api/file/AbC_123');
});

test('PD, MF and MF2 remain distinct while unsupported labels are ignored', () => {
  const items = parseSupportedServers([
    doc('PD', 'https://pixeldrain.com/u/one'),
    doc('MF', 'https://www.mediafire.com/file/a/video.mp4'),
    doc('MF2', 'https://www.mediafire.com/file/b/video.mp4'),
    doc('OTHER', 'https://example.org/video.mp4'),
    { mapValue: { fields: { ...doc('MF','https://www.mediafire.com/file/c/x.mp4').mapValue.fields, visible: { booleanValue: false } } } }
  ]);
  assert.deepEqual(items.map(x => x.serverType), ['PD', 'MF', 'MF2']);
});

test('AnimeWitcher classifies GoFile, StreamWish and VidHide by verified host', () => {
  const items = parseSupportedServers([
    doc('MG', 'https://gofile.io/d/abc123'),
    doc('SF', 'https://streamwish.fun/e/episode'),
    doc('ST', 'https://vidhidepro.com/v/episode'),
    doc('OTHER', 'https://unrelated.example/video')
  ]);
  assert.deepEqual(items.map(x => x.serverType), ['GOFILE', 'STREAMWISH', 'VIDHIDE']);
});


test('new providers are detected from original_link or direct_link when link is only a wrapper', () => {
  const fields = doc('MG', 'https://redirect.example/watch').mapValue.fields;
  fields.original_link = { stringValue: 'https://gofile.io/d/real-file' };
  const second = doc('SF', 'https://redirect.example/stream').mapValue.fields;
  second.direct_link = { stringValue: 'https://streamwish.to/e/real-episode' };
  const items = parseSupportedServers([{ mapValue: { fields } }, { mapValue: { fields: second } }]);
  assert.deepEqual(items.map(x => [x.serverType, x.originalUrl]), [
    ['GOFILE', 'https://gofile.io/d/real-file'],
    ['STREAMWISH', 'https://streamwish.to/e/real-episode']
  ]);
});

test('AnimeWitcher detects StreamWish and VidHide from host even with unknown source labels', () => {
  const items = parseSupportedServers([
    doc('UNKNOWN', 'https://www.streamwish.fun/e/episode'),
    doc('UNKNOWN', 'https://vidhide.net/v/episode')
  ]);
  assert.deepEqual(items.map(x => x.serverType), ['STREAMWISH', 'VIDHIDE']);
});

test('MG is accepted as a GoFile alias even when its URL is a redirect wrapper', () => {
  const items = parseSupportedServers([doc('MG', 'https://redirect.example/gofile/abc123')]);
  assert.deepEqual(items.map(x => x.serverType), ['GOFILE']);
});

test('MediaFire resolver follows an allowed redirect and rejects an external redirect', async () => {
  const direct = 'https://download123.mediafire.com/token/video.mp4';
  const ok = await resolveMediaFire('https://www.mediafire.com/file/id/video/file', {
    fetcher: async () => new Response(null, { status: 302, headers: { location: direct } })
  });
  assert.equal(ok, direct);
  await assert.rejects(() => resolveMediaFire('https://www.mediafire.com/file/id/video/file', {
    fetcher: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/file.mp4' } })
  }), /نطاق غير مسموح/);
});

test('MediaFire resolver extracts the documented download button', async () => {
  const direct = 'https://download55.mediafire.com/token/video.mp4';
  const html = '<html><a id="downloadButton" href="' + direct + '">Download</a></html>';
  const result = await resolveMediaFire('https://www.mediafire.com/file/id/video/file', {
    fetcher: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
  });
  assert.equal(result, direct);
});

test('AniList ID is not treated as Firestore animePath; episode is matched by number and doc_id', async () => {
  const requests = [];
  const fetcher = async (url, init = {}) => {
    const parsed = new URL(url);
    requests.push({ url, method: init.method || 'GET' });
    if (parsed.hostname === 'firestore.googleapis.com') {
      const path = decodeURIComponent(parsed.pathname.split('/documents/')[1] || '');
      if (path === 'Settings/constants') return new Response(JSON.stringify({ fields: { search_settings: { mapValue: { fields: {
        app_id_v3: { stringValue: 'APP123' }, api_key: { stringValue: 'PUBLIC_SEARCH_KEY' }
      } } } } }), { status: 200 });
      if (path === 'anime_list/series-slug/episodes_summery/summery') return new Response(JSON.stringify({ fields: { episodes: { arrayValue: { values: [
        { mapValue: { fields: { doc_id: { stringValue: 'episode-1' }, number: { integerValue: '1' }, name: { stringValue: 'Episode 1' } } } },
        { mapValue: { fields: { doc_id: { stringValue: 'episode-7' }, number: { integerValue: '7' }, name: { stringValue: 'Episode 7' } } } }
      ] } } } }), { status: 200 });
      if (path === 'anime_list/series-slug/episodes/episode-7/servers2/all_servers') return new Response(JSON.stringify({ fields: { servers: { arrayValue: { values: [
        doc('PD', 'https://pixeldrain.com/u/abc'), doc('MF', 'https://www.mediafire.com/file/mf/video'), doc('MF2', 'https://www.mediafire.com/file/mf2/video')
      ] } } } }), { status: 200 });
      return new Response('', { status: 404 });
    }
    if (parsed.hostname.toLowerCase() === 'app123-dsn.algolia.net') return new Response(JSON.stringify({ hits: [
      { objectID: 'series-slug', name: 'Sample Anime', english_title: 'Sample Anime', doc_ref: 'anime_list/series-slug' }
    ] }), { status: 200 });
    throw new Error('Unexpected request ' + url);
  };
  const source = createAnimeWitcherSource({ apiKey: 'TEST_KEY', fetcher });
  const result = await source.fetchEpisodeServers({ anime: { anilistId: 777, title: 'Sample Anime', names: ['Sample Anime'] }, episode: 7 });
  assert.equal(result.animePath, 'series-slug');
  assert.equal(result.sourceEpisodeId, 'episode-7');
  assert.deepEqual(result.items.map(x => x.serverType), ['PD', 'MF', 'MF2']);
  assert.ok(requests.some(x => x.url.includes('/anime_list/series-slug/episodes/episode-7/servers2/all_servers')));
  assert.ok(!requests.some(x => x.url.includes('/anime_list/777/')));
});
