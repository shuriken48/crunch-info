# Crunch Info

A [Violentmonkey](https://violentmonkey.github.io/) userscript for Crunchyroll series pages. It adds an **INFO** button beside the top-right **More** menu and opens a dark slide-in panel.

| | |
| --- | --- |
| Script | [`crunch-info.user.js`](crunch-info.user.js) |
| Version | 1.0.16 |
| License | [MIT](LICENSE) |
| Source | [github.com/shuriken48/crunch-info](https://github.com/shuriken48/crunch-info) |
| Issues | [github.com/shuriken48/crunch-info/issues](https://github.com/shuriken48/crunch-info/issues) |
| Runs on | `https://www.crunchyroll.com/series/*` and locale paths such as `/fr/series/*` |
| Grants | `GM_xmlhttpRequest`, `GM_setValue`, `GM_getValue`, `GM_deleteValue`, `GM_listValues`, `GM_addStyle`, `unsafeWindow` |

There is no build step or package manager. The script is a single self-contained JavaScript file. History of behavior changes is in [CHANGELOG.md](CHANGELOG.md).

## What it does

The button sits immediately to the left of the top-right **More** menu. The **More details** control under the synopsis is left alone. If a redraw removes the button, the script puts it back. If it cannot share the menu’s row, it is pinned to that menu’s left.

The button takes its colors from the page. The border and **INFO** label match **Add to Watchlist**. The resting background is semi-transparent black so the series image shows through. While the panel is open, the button uses the same solid orange as the **Watch** button.

The panel shows, in order:

- **Lists.** Whether the series is on your Watchlist, and which Crunchylists include it. **On your Watchlist** opens `/watchlist`. Each Crunchylist name opens `/crunchylists/{list id}`. Locale prefixes are kept, so a French series page links to `/fr/watchlist`. A list the series is not on stays plain text. Those links stay in the same tab.
- **Ratings.** AniList score and all-time rank, and the MyAnimeList score and rank.
- **Status.** Airing status for the whole series, from the latest season or sequel, not from the season open on the page. The latest season is named in English. When AniList has only a romaji title, the script builds one from the series title, such as “Season 4 Part 5”.
- **Details.** Next episode air date and a live countdown, episodes watched out of the total, studio, and source (manga, light novel, original, and so on).
- **Related.** Side stories, spin-offs, movies, and other linked anime, with English titles and AniList and MyAnimeList links. Numbered seasons of the same series, such as Season 4 or Part 5, are left out.

The panel header is the series name from the page, plus AniList and MyAnimeList links. It does not repeat a database title or an older season under that name. A possible but uncertain match is labeled in the panel. Missing fields are a dash, and a failed request leaves the rest of the panel usable.

## Install

1. Install [Violentmonkey](https://violentmonkey.github.io/).
2. Install from the raw script URL, or open `crunch-info.user.js` and accept the install prompt:

   `https://raw.githubusercontent.com/shuriken48/crunch-info/refs/heads/main/crunch-info.user.js`

3. Allow the grants and the connections to `graphql.anilist.co`, `api.jikan.moe`, and `myanimelist.net` if the manager asks.
4. Confirm the script is enabled.
5. Open a series page, for example [Demon Slayer](https://www.crunchyroll.com/series/GY8VEQ95Y/demon-slayer-kimetsu-no-yaiba).

Violentmonkey can pick up later updates from the `@updateURL` in the script header. That URL is the same raw file on `main`.

## Use

Click **INFO**. The panel slides in from the right. Close it with the × button, the backdrop, or Escape. Each section can be collapsed.

Sign in on Crunchyroll to see your Watchlist, Crunchylists, and watch progress. Ratings still load when you are signed out.

**Refresh** in the panel header bypasses the cache for the series you are viewing.

## How a series is matched

The script reads the Crunchyroll series id and slug from the page URL, and the title from the page. It searches the AniList GraphQL API and keeps the result whose Crunchyroll link contains that id or slug, or whose title matches. If AniList does not return a usable match, it searches Jikan.

MyAnimeList’s own API needs OAuth. Scores and ranks come from Jikan. When Jikan has no score, the script reads the score, rank, and status from the MyAnimeList anime page. AniList’s `idMal` is used when it is present, which avoids a title search.

Status follows AniList sequels, up to 12 hops, and stops at the newest main installment. Spin-offs and side stories are not treated as the next season.

## Progress

Watched episodes are counted from Crunchyroll, not from AniList:

- Seasons are de-duplicated so a dub is not added on top of the same season. Every audio-version id is kept.
- An episode counts when any version is fully watched, or when its playhead is at least 80% of the duration.
- A season or the series marked watched counts as every episode in that season, including when the mark is stored on the other audio version.
- Episode cards on the series page count when they link to `/watch/` and show a Watched label or a full progress bar.
- Extra version ids can only raise the count. An empty lookup does not replace a higher one.

If that count cannot be built, the panel shows the continue-watching season and episode instead. The next episode date comes from AniList. The countdown runs locally from that timestamp.

## Cache

Responses are stored with Violentmonkey (`GM_setValue`), keyed by series id. Finished shows are kept for 12 hours, airing shows for 30 minutes, list membership for 10 minutes, and progress for 5 minutes. An expired entry is shown again if a refresh fails. A past air date is treated as stale.

Watchlist membership, Crunchylist membership, and watch progress are not copied into the page `localStorage`.

## Config

Edit the `CONFIG` object at the top of `crunch-info.user.js`.

| Field | Role |
| --- | --- |
| `debug` | Log match scores in the console. Tokens are not logged. |
| `ttl` | Cache lifetimes in milliseconds. |
| `match` | Score cutoffs for a confident or possible title match. |
| `moreNames` | Accessible names treated as the series More menu, besides an English “More…” label. |
| `endpoints` | AniList, Jikan, and Crunchyroll paths. |
| `webClientBasic` | Public Crunchyroll web client id used to exchange the existing login cookie. It is not a user secret. |
| `jikanGapMs` | Minimum gap between Jikan calls. |
| `fallbackButtonMs` | How long to wait for the More menu before pinning INFO to the top-right. |

## Limits

- Series pages only. Episode watch URLs are unchanged.
- Crunchylists that the account cannot read are reported as unavailable.
- Jikan and AniList can rate-limit. The panel keeps the last saved copy when it has one.
- Related rows are side stories, spin-offs, movies, and similar anime. Manga adaptations are left out, and so are numbered seasons of the same series.
