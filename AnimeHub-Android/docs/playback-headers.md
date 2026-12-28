# Playback links and request headers

## What was broken
A resolver could finish with a correct direct URL and the player still failed, because the request
headers the source needs (Referer / Origin / User-Agent) were lost on the way to the player:

1. `candidates()` in `src/main.js` copied only a Referer string, never a header map.
2. The device path called `playSource(direct, resumeAt, '')`, which discards the Referer.
3. For progressive files `playSource` ran `video.src = source`. An HTML5 `<video>` cannot send
   custom headers at all, so any link that needs them was requested bare and refused.
4. The native HLS loader only understood a single Referer string.

## How it works now
`resolver -> normalizePlayLink -> chooseRoute -> deliverToPlayer`

| Link | Route |
|---|---|
| HLS (`.m3u8`) | hls.js with the native loader, sending the full header map |
| Direct file, no identity headers (PD, MF, MF2) | `video.src` as before |
| Direct file that needs headers (Anime3rb) | native `HeaderProxy` plugin, `video.src` = `http://127.0.0.1:<port>/p/<id>` |
| Direct file that needs headers, no proxy available | fails with an explicit reason (never a header-less request) |
| Embed page (Witanime hosts) | not played; reported as an embed |

Legacy links that only carry a best-effort Referer keep their old behavior (`strict: false`).

## Native plugin
`native/HeaderProxyPlugin.java` is copied into the generated Android project by
`scripts/add-native-plugins.mjs` (a CI step right after `npx cap add android`). It binds to
127.0.0.1 only, uses a 128-bit random session id, fetches HTTPS upstreams only, follows at most
5 validated redirects, forwards `Range`, and refuses upstreams that answer with a web page.
It forwards headers the resolver supplied; it does not solve or bypass any challenge.

## Sources
`src/sources/{anime3rb,witanime,animewitcher}.js` are independent resolvers, each with its own
HTTP client and cookie jar. A Cloudflare challenge throws `SourceBlockedError` and is never
solved; Premium entries are skipped; Witanime stops at the first HTTP 429.
PD, MF and MF2 stay separate server codes.

Credit: the flows were re-implemented from the providers in
https://github.com/Abodabodd/re-3arabi (its README allows use and modification with attribution).
No code was copied and its CloudflareSolver is intentionally not used.

Not connected yet: Anime3rb and Witanime have no AniList-to-site episode lookup in this app, so
their resolvers are not yet reachable from the episode screen. `resolvePlayLinks()` is the entry point.
