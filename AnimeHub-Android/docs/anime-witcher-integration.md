# Anime Witcher v1.5.2 — Reverse-engineering notes for AnimeHub

This document preserves the findings from the Anime Witcher APK analysis and records how they are being integrated into AnimeHub. It is documentation of observed behavior, not a claim that every Anime Witcher feature is already implemented in AnimeHub.

## Scope and compatibility rule

- AnimeHub remains the active application and source of truth.
- Integration is additive: keep the existing AniVexa discovery, subtitle pipeline, player, translation services, admin panel, and server APIs working.
- Do not copy Anime Witcher's inactive or incomplete paths as if they were working features.
- New source adapters must be isolated, tested, and connected to the existing source-selection and playback flow.

## Findings from the APK analysis

### MediaFireResolver

Observed behavior in Anime Witcher:

- Supports MediaFire page hosts: `mediafire.com`, `www.mediafire.com`, and `m.mediafire.com`.
- Protocol-relative links (`//...`) are normalized to HTTPS. It does not blindly prepend HTTPS to arbitrary hostless strings.
- Allows a bounded redirect chain (maximum three page requests) with a short request timeout (about ten seconds).
- A successful resolution must end at a `downloadN.mediafire.com` host with a non-empty path.
- Reads the download link from HTML anchors, with an href scan as a fallback.
- The resolver returns a direct download URL; it does not itself implement video playback.

AnimeHub integration:

- `src/mediafire-resolver.js` is a standalone resolver with an injectable request adapter.
- `src/anivexa.js` recognizes MediaFire page/direct URLs as a distinct `mediafire` stream type instead of discarding them as unsupported embeds.
- `src/main.js` resolves the page before passing the resulting URL to the existing video player. On Android it uses Capacitor's native HTTP client; in browser builds it uses fetch.
- A generation guard prevents a late MediaFire response from replacing a newer source selected by the user.
- Redirect targets are restricted to the known MediaFire page hosts or the direct-download host pattern. Arbitrary external redirects are rejected.

### Server naming and priority

Observed in Anime Witcher's server list:

| Server label | Priority |
|---|---:|
| PD | 0 |
| MF / MF2 | 1 |
| GF | 2 |
| Anime3rb | 3 |
| Other | 4 |

The server names are case-sensitive for routing/support checks. Sorting may uppercase names separately, so a lowercase label must not be assumed to be a supported route.

AnimeHub integration:

- `src/failover.js` now applies the same relative priority when a source exposes one of these exact server labels.
- An explicitly selected preferred provider remains first.
- Otherwise the exact server labels are ordered PD, MF/MF2, GF, then Anime3rb in both automatic failover and the visible source selector.
- The library URL follows those named servers; other AnimeHub sources remain available as fallbacks.
- This ordering only applies when the upstream watch response actually supplies the exact `server` label. It does not create missing server sources.

### Subtitle model and player findings

Observed in Anime Witcher:

- `EpisodeModel` contains `subs_List`; `SubModel` includes `bunny_video_id`, `sub_name`, and `temp_video_uri`.
- The analyzed episode flow did not populate `subs_List` or pass it into the server-selection/player flow.
- `VideoPlayerActivity.playVideo()` creates a video item from the URL without a subtitle configuration.
- `playVideoSubtitle(Uri)` was empty and no active caller was found in the analyzed path.
- Therefore, the presence of these model fields is not evidence that Anime Witcher was actually loading those subtitles in the analyzed flow.

AnimeHub already has an active subtitle path:

- `src/source-subtitle.js` selects usable source subtitle files.
- `src/subtitles.js` downloads and loads subtitle tracks, supports native text tracks, and uses libass for ASS.
- The app already has Arabic track detection and AI translation integration.

Integration rule: connect any newly discovered subtitle source metadata to AnimeHub's existing track format and subtitle session. Do not replace the working subtitle engine with an unverified copy of Anime Witcher's unused model fields.

### Anime3rb and GoFile

Observed in the analyzed Anime Witcher code:

- `AwPlayerStream.createAnime3rb` validates an HTTPS Anime3rb episode URL and a supported quality label, then creates an `anime_witcher://play` URI/category for the external AW Player.
- The inspected code did not contain the actual Anime3rb media extraction; that appears to be delegated to the external player.
- GoFile similarly creates an external-player URI/category rather than exposing a complete extractor in the inspected method.

Integration rule: do not invent an Anime3rb or GoFile extractor based only on URI construction. Continue analysis of the actual extraction path before implementing those adapters.

## Current implementation status

- [x] Isolated MediaFire resolver added.
- [x] MediaFire and MF2 links recognized during Anivexa watch parsing.
- [x] MediaFire resolution connected to the existing player path.
- [x] Exact Anime Witcher server priority added to automatic source failover.
- [x] Visible source selector is re-rendered in the same priority order as sources arrive.
- [x] Tests added for MediaFire URL recognition, HTML link extraction, redirects, external redirect rejection, MF/MF2 parsing, and server ordering.
- [ ] Verify live MediaFire resolution and playback on an Android device; automated resolver tests do not prove a particular provider's live page is extractable.
- [ ] Anime3rb/GoFile extraction is not implemented: the analyzed Anime Witcher methods only construct external AW Player intents. The actual AW Player extraction implementation is still required.
- [ ] Inspect any newly discovered subtitle population path before adding further subtitle adapters.

## Files changed for the first integration slice

- `src/mediafire-resolver.js` (new)
- `src/anivexa.js`
- `src/main.js`
- `src/failover.js`
- `test/mediafire-resolver.test.js` (new)
- `test/core.test.js`
- `.github/workflows/animehub-arabic-apk.yml` (enable CI on the integration branch)
