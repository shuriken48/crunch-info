// ==UserScript==
// @name         Crunch Info
// @namespace    crunch-info
// @version      1.0.16
// @description  INFO button on Crunchyroll series pages with your lists, AniList and MyAnimeList ratings, status, next episode, and progress.
// @author       shuriken48
// @icon         https://www.crunchyroll.com/build/assets/img/favicons/favicon-v2-96x96.png
// @license      MIT
// @supportURL   https://github.com/shuriken48/crunch-info/issues
// @homepageURL  https://github.com/shuriken48/crunch-info
// @downloadURL  https://raw.githubusercontent.com/shuriken48/crunch-info/refs/heads/main/crunch-info.user.js
// @updateURL    https://raw.githubusercontent.com/shuriken48/crunch-info/refs/heads/main/crunch-info.user.js
// @match        https://www.crunchyroll.com/series/*
// @match        https://www.crunchyroll.com/*/series/*
// @match        https://crunchyroll.com/series/*
// @match        https://crunchyroll.com/*/series/*
// @run-at       document-start
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      graphql.anilist.co
// @connect      api.jikan.moe
// @connect      myanimelist.net
// ==/UserScript==

/*
 * Crunch Info
 * -----------
 * Series pages only (…/series/{id}/…). The INFO button sits beside the
 * top-right More menu, not the More details control under the synopsis.
 * The panel reads, in order:
 *   1. Crunchyroll, with the logged-in session (Watchlist, Crunchylists, progress)
 *   2. AniList GraphQL (match, score, rank, status, air date, studio, source, relations)
 *   3. Jikan (MyAnimeList score, rank, status; search fallback when AniList misses)
 *
 * Matching prefers a Crunchyroll id or slug on the AniList external link, then
 * the page title. Responses are cached in ViolentMonkey storage. List membership
 * is never written to the page's localStorage.
 *
 * Crunchyroll is a React SPA: the button is re-inserted if a render removes it,
 * and client-side route changes restart the panel.
 */
(function () {
  "use strict";

  if (typeof document === "undefined") return;

  // ---------------------------------------------------------------------------
  // Config. Paths, labels, and TTLs live here so a site change is a small edit.
  // ---------------------------------------------------------------------------

  const CONFIG = {
    debug: false,
    cachePrefix: "crunch-info:v1:",
    // Public web client id from Crunchyroll's login page (empty secret). Not a user credential.
    // Base64 of "noaihdevm_6iyg0a8l0q:". Used only to exchange the existing etp_rt cookie.
    webClientBasic: "Basic bm9haWhkZXZtXzZpeWcwYThsMHE6",
    requestTimeoutMs: 15000,
    jikanGapMs: 450,
    fallbackButtonMs: 8000,
    // Exact accessible names of the top-right series menu. "More details" is not one of these.
    moreNames: ["more", "plus", "más", "mas", "mehr", "altro", "mais", "encore", "ещё", "еще", "更多", "その他", "더보기", "meer"],
    match: { confidentLink: 150, confidentTitle: 90, weak: 60 },
    ttl: {
      airingMs: 30 * 60 * 1000,
      finishedExternalMs: 12 * 60 * 60 * 1000,
      missMs: 6 * 60 * 60 * 1000,
      listsMs: 10 * 60 * 1000,
      progressMs: 5 * 60 * 1000,
      seasonsMs: 12 * 60 * 60 * 1000,
    },
    localeByPrefix: {
      fr: "fr-FR",
      de: "de-DE",
      es: "es-419",
      "es-es": "es-ES",
      it: "it-IT",
      pt: "pt-BR",
      "pt-br": "pt-BR",
      "pt-pt": "pt-PT",
      ru: "ru-RU",
      ar: "ar-SA",
      hi: "hi-IN",
    },
    endpoints: {
      anilist: "https://graphql.anilist.co",
      jikan: "https://api.jikan.moe/v4",
      token: "/auth/v1/token",
      me: "/accounts/v1/me",
      profile: "/accounts/v1/me/profile",
      series: "/content/v2/cms/series/{id}",
      seasons: "/content/v2/cms/series/{id}/seasons",
      seasonEpisodes: "/content/v2/cms/seasons/{id}/episodes",
      playheads: "/content/v2/{account}/playheads",
      upNext: "/content/v2/discover/up_next/{id}",
      watchlist: "/content/v2/{account}/watchlist",
      customLists: "/content/v2/{account}/custom-lists",
      customListsFallback: "/content/v2/{account}/custom_lists",
    },
  };

  const ANILIST_SEARCH = `
    query ($search: String!) {
      Page(page: 1, perPage: 8) {
        media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
          id
          idMal
          format
          status
          episodes
          source
          popularity
          averageScore
          weightedScore
          siteUrl
          title { romaji english native userPreferred }
          synonyms
          externalLinks { site url }
          rankings { rank type format context allTime season year }
          nextAiringEpisode { airingAt timeUntilAiring episode }
          mainStudios: studios(isMain: true) { nodes { name siteUrl } }
          otherStudios: studios(isMain: false) { nodes { name siteUrl isAnimationStudio } }
          relations {
            edges {
              relationType
              node {
                id
                idMal
                type
                format
                status
                seasonYear
                startDate { year month day }
                siteUrl
                title { romaji english userPreferred }
              }
            }
          }
        }
      }
    }
  `;

  // Follows one season so status can walk to the newest sequel, not the season on the page.
  const ANILIST_FOLLOW = `
    query ($id: Int) {
      Media(id: $id, type: ANIME) {
        id
        idMal
        format
        status
        seasonYear
        startDate { year month day }
        title { romaji english userPreferred }
        relations {
          edges {
            relationType
            node {
              id
              idMal
              type
              format
              status
              seasonYear
              startDate { year month day }
              title { romaji english userPreferred }
            }
          }
        }
      }
    }
  `;

  // ---------------------------------------------------------------------------
  // Pure helpers. No DOM and no network, so the matching rules stay testable.
  // ---------------------------------------------------------------------------

  const Logic = (function () {
    /* __LOGIC_START__ */
    "use strict";

    const STATUS_LABEL = {
      FINISHED: "Finished",
      RELEASING: "Airing",
      NOT_YET_RELEASED: "Not yet aired",
      CANCELLED: "Cancelled",
      HIATUS: "Hiatus",
    };

    const SOURCE_LABEL = {
      ORIGINAL: "Original",
      MANGA: "Manga",
      LIGHT_NOVEL: "Light Novel",
      VISUAL_NOVEL: "Visual Novel",
      VIDEO_GAME: "Video Game",
      OTHER: "Other",
      NOVEL: "Novel",
      DOUJINSHI: "Doujinshi",
      ANIME: "Anime",
      WEB_NOVEL: "Web Novel",
      LIVE_ACTION: "Live Action",
      GAME: "Game",
      COMIC: "Comic",
      MULTIMEDIA_PROJECT: "Multimedia Project",
      PICTURE_BOOK: "Picture Book",
    };

    const FORMAT_LABEL = {
      TV: "TV",
      TV_SHORT: "TV Short",
      MOVIE: "Movie",
      SPECIAL: "Special",
      OVA: "OVA",
      ONA: "ONA",
      MUSIC: "Music",
    };

    const RELATION_LABEL = {
      SEQUEL: "Sequel",
      PREQUEL: "Prequel",
      SIDE_STORY: "Side story",
      PARENT: "Parent story",
      SPIN_OFF: "Spin-off",
      ALTERNATIVE: "Alternative",
      SUMMARY: "Summary",
      COMPILATION: "Compilation",
      CONTAINS: "Contains",
      OTHER: "Related",
    };

    const RELATION_ORDER = ["SEQUEL", "PREQUEL", "SIDE_STORY", "PARENT", "SPIN_OFF", "ALTERNATIVE", "SUMMARY", "COMPILATION", "CONTAINS", "OTHER"];
    const RELATION_SKIP = new Set(["CHARACTER", "ADAPTATION", "SOURCE"]);
    const STOP = new Set(["the", "a", "an", "of", "and", "to", "no", "wa", "wo", "ga", "ni", "de"]);

    function numberOrNull(value) {
      if (typeof value === "number" && isFinite(value)) return value;
      if (typeof value === "string" && value.trim() && isFinite(Number(value))) return Number(value);
      return null;
    }

    function formatEnum(value) {
      return String(value || "")
        .toLowerCase()
        .replace(/(^|_)([a-z])/g, function (_, boundary, char) {
          return (boundary ? " " : "") + char.toUpperCase();
        });
    }

    function normalizeTitle(value) {
      return String(value || "")
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/&/g, " and ")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .replace(/\s+/g, " ");
    }

    function cleanPageTitle(value) {
      return String(value || "")
        .replace(/\s*[\|\-–—]\s*(?:Watch on Crunchyroll|Crunchyroll)\s*$/i, "")
        .replace(/^Watch\s+/i, "")
        .trim();
    }

    function titleVariants(value) {
      const full = cleanPageTitle(value);
      const out = [];
      if (full) out.push(full);
      // Split "Title: Subtitle" and "Title - Subtitle" without breaking "Re:ZERO".
      const cut = full.split(/\s*[:|]\s+|\s+[-–—]\s+/)[0].trim();
      if (cut && normalizeTitle(cut) !== normalizeTitle(full) && normalizeTitle(cut).length >= 3) out.push(cut);
      return out;
    }

    function parseSeriesPath(pathname) {
      const parts = String(pathname || "").split("/").filter(Boolean);
      const index = parts.indexOf("series");
      if (index < 0 || index + 1 >= parts.length) return null;
      const id = parts[index + 1];
      // Series ids are opaque and contain a digit. This ignores decorative /series/ segments.
      if (!/^[A-Za-z0-9]{6,}$/.test(id) || !/\d/.test(id)) return null;
      let slug = "";
      if (parts[index + 2]) {
        try {
          slug = decodeURIComponent(parts[index + 2]);
        } catch (error) {
          slug = parts[index + 2];
        }
      }
      return { id: id, slug: slug };
    }

    // Locale segments that sit before /series/ on this page, such as /fr or /es-es.
    function siteLocalePrefix(pathname) {
      const parts = String(pathname || "").split("/").filter(Boolean);
      const index = parts.indexOf("series");
      if (index <= 0) return "";
      const prefix = [];
      for (let i = 0; i < index; i += 1) {
        if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,15}$/.test(parts[i])) return "";
        prefix.push(parts[i]);
      }
      return "/" + prefix.join("/");
    }

    function watchlistPath(pathname) {
      return siteLocalePrefix(pathname) + "/watchlist";
    }

    // One Crunchylist page is /crunchylists/{listId}. A bad id must not become a path.
    function crunchylistPath(listId, pathname) {
      const id = String(listId || "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,80}$/.test(id)) return null;
      return siteLocalePrefix(pathname) + "/crunchylists/" + id;
    }

    function safeSitePath(value) {
      const path = String(value || "");
      if (path.charAt(0) !== "/" || path.charAt(1) === "/" || path.indexOf("\\") !== -1) return null;
      if (/[\s?#]/.test(path)) return null;
      return path;
    }

    function tokens(value) {
      return normalizeTitle(value).split(" ").filter(function (token) {
        return token && !STOP.has(token);
      });
    }

    function editDistance(left, right) {
      if (left === right) return 0;
      if (Math.abs(left.length - right.length) > 2) return 3;
      const row = new Array(right.length + 1);
      for (let column = 0; column <= right.length; column += 1) row[column] = column;
      for (let i = 1; i <= left.length; i += 1) {
        let previous = row[0];
        row[0] = i;
        for (let j = 1; j <= right.length; j += 1) {
          const current = row[j];
          const cost = left[i - 1] === right[j - 1] ? 0 : 1;
          row[j] = cost === 0 ? previous : Math.min(previous, row[j], row[j - 1]) + 1;
          previous = current;
        }
      }
      return row[right.length];
    }

    function tokensClose(left, right) {
      if (left === right) return true;
      if (left.length < 7 || right.length < 7) return false;
      if (left.slice(0, 3) !== right.slice(0, 3)) return false;
      return editDistance(left, right) <= 2;
    }

    function tokenScore(left, right) {
      const a = tokens(left);
      const b = tokens(right);
      if (!a.length || !b.length) return 0;
      const unused = b.slice();
      let shared = 0;
      a.forEach(function (token) {
        const index = unused.findIndex(function (other) { return tokensClose(token, other); });
        if (index === -1) return;
        shared += 1;
        unused.splice(index, 1);
      });
      const union = a.length + b.length - shared;
      const ratio = union ? shared / union : 0;
      if (ratio === 1 && a.length >= 2 && b.length >= 2) return 92;
      if (ratio >= 0.8 && shared >= 2) return 88;
      if (ratio < 0.34) return Math.round(ratio * 40);
      return Math.round(40 + ratio * 30);
    }

    function bestTitleScore(queries, media) {
      const names = [
        media && media.title && media.title.romaji,
        media && media.title && media.title.english,
        media && media.title && media.title.native,
        media && media.title && media.title.userPreferred,
      ].concat(Array.isArray(media && media.synonyms) ? media.synonyms : []).filter(function (name) {
        return typeof name === "string" && name.trim();
      });
      let best = 0;
      (queries || []).forEach(function (query) {
        const normalizedQuery = normalizeTitle(query);
        if (normalizedQuery.length < 2) return;
        names.forEach(function (name) {
          const normalizedName = normalizeTitle(name);
          if (!normalizedName) return;
          if (normalizedQuery === normalizedName) {
            best = Math.max(best, 100);
            return;
          }
          const shorter = normalizedQuery.length < normalizedName.length ? normalizedQuery : normalizedName;
          const longer = shorter === normalizedQuery ? normalizedName : normalizedQuery;
          if (shorter.length >= 6 && longer.indexOf(shorter) !== -1) {
            const ratio = shorter.length / longer.length;
            best = Math.max(best, ratio >= 0.72 ? 90 : 68);
            return;
          }
          best = Math.max(best, tokenScore(normalizedQuery, normalizedName));
        });
      });
      return best;
    }

    function crunchyrollLinkScore(seriesId, slug, links) {
      const id = String(seriesId || "").toLowerCase();
      const normalizedSlug = String(slug || "").toLowerCase();
      let best = 0;
      (links || []).forEach(function (link) {
        let url;
        try {
          url = new URL(link && link.url ? link.url : "https://invalid.invalid/");
        } catch (error) {
          return;
        }
        const host = url.hostname.toLowerCase().replace(/\.$/, "");
        const onCrunchyroll = host === "crunchyroll.com" || host.endsWith(".crunchyroll.com");
        const named = String((link && link.site) || "").toLowerCase() === "crunchyroll";
        if (!onCrunchyroll && !named) return;
        let path = url.pathname;
        try {
          path = decodeURIComponent(url.pathname);
        } catch (error) {
          path = url.pathname;
        }
        const segments = path.toLowerCase().split("/").filter(Boolean);
        if (id && segments.indexOf(id) !== -1) best = Math.max(best, 220);
        if (normalizedSlug.length >= 4 && segments.indexOf(normalizedSlug) !== -1) best = Math.max(best, 160);
      });
      return best;
    }

    function chooseMatch(candidates, context, thresholds) {
      const limits = Object.assign({ confidentLink: 150, confidentTitle: 90, weak: 60 }, thresholds || {});
      const titles = (context && context.titles) || [];
      const scored = [];
      (candidates || []).forEach(function (media, index) {
        if (!media) return;
        const title = bestTitleScore(titles, media);
        const link = crunchyrollLinkScore(context && context.seriesId, context && context.slug, media.externalLinks);
        const score = title + link;
        if (score <= 0) return;
        scored.push({ media: media, title: title, link: link, score: score, index: index });
      });
      scored.sort(function (a, b) {
        return (b.score - a.score)
          || ((b.media.popularity || 0) - (a.media.popularity || 0))
          || (a.index - b.index);
      });
      const top = scored[0];
      if (!top) return null;
      const confident = top.link >= limits.confidentLink || top.title >= limits.confidentTitle || top.score >= 100;
      const weak = !confident && top.score >= limits.weak;
      if (!confident && !weak) return null;
      return {
        media: top.media,
        score: top.score,
        titleScore: top.title,
        link: top.link,
        confident: confident,
        weak: weak,
      };
    }

    function cacheState(entry, now) {
      if (!entry || typeof entry.savedAt !== "number" || !isFinite(entry.savedAt)) return "miss";
      if (entry.data && typeof entry.data.nextAiringAt === "number" && entry.data.nextAiringAt <= now) return "stale";
      if (typeof entry.ttl !== "number" || entry.ttl < 0) return "stale";
      return (now - entry.savedAt < entry.ttl) ? "fresh" : "stale";
    }

    function formatAniListStatus(status) {
      if (!status) return null;
      return STATUS_LABEL[status] || formatEnum(status);
    }

    function formatSource(anilistSource, malSource) {
      if (anilistSource && SOURCE_LABEL[anilistSource]) return SOURCE_LABEL[anilistSource];
      if (typeof anilistSource === "string" && anilistSource.trim()) return formatEnum(anilistSource);
      if (typeof malSource === "string" && malSource.trim()) return malSource.trim();
      return null;
    }

    function formatMediaFormat(format) {
      if (!format) return null;
      return FORMAT_LABEL[format] || formatEnum(format);
    }

    function formatCountdown(airingAtMs, nowMs) {
      const delta = airingAtMs - nowMs;
      if (!isFinite(delta)) return null;
      if (delta <= 0) return "Airing now or just aired";
      const totalSeconds = Math.floor(delta / 1000);
      const days = Math.floor(totalSeconds / 86400);
      const hours = Math.floor((totalSeconds % 86400) / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      if (days > 0) return "in " + days + "d " + hours + "h";
      if (hours > 0) return "in " + hours + "h " + minutes + "m";
      if (minutes > 0) return "in " + minutes + "m " + seconds + "s";
      return "in " + seconds + "s";
    }

    function pickRank(rankings, format) {
      const rated = (Array.isArray(rankings) ? rankings : []).filter(function (rank) {
        return rank && rank.type === "RATED" && typeof rank.rank === "number" && rank.rank > 0;
      });
      if (!rated.length) return null;
      const allTime = rated.filter(function (rank) { return rank.allTime; });
      const pool = allTime.length ? allTime : rated;
      const sameFormat = format ? pool.filter(function (rank) { return rank.format === format; }) : [];
      const chosen = (sameFormat.length ? sameFormat : pool).slice().sort(function (a, b) {
        return a.rank - b.rank;
      })[0];
      return {
        rank: chosen.rank,
        context: chosen.allTime ? "all time" : (chosen.context || ""),
      };
    }

    function dedupeSeasons(seasons) {
      const grouped = new Map();
      const loose = [];
      (seasons || []).forEach(function (season) {
        const episodes = numberOrNull(season && season.episodes);
        if (episodes == null || episodes <= 0 || episodes > 5000) return;
        const title = String((season && season.title) || "");
        const isDub = /\bdub\b/i.test(title);
        const seasonNumber = numberOrNull(season && season.seasonNumber);
        const ids = [];
        (season && season.ids || []).forEach(function (id) {
          if (id && ids.indexOf(id) === -1) ids.push(id);
        });
        if (season && season.id && ids.indexOf(season.id) === -1) ids.push(season.id);
        const row = {
          id: season && season.id || null,
          ids: ids,
          seasonNumber: seasonNumber,
          episodes: episodes,
          title: title,
          isDub: isDub,
        };
        if (seasonNumber == null) {
          loose.push(row);
          return;
        }
        const key = String(seasonNumber);
        const previous = grouped.get(key);
        function keep(next) {
          const merged = [];
          (row.ids || []).concat(previous && previous.ids || []).forEach(function (id) {
            if (id && merged.indexOf(id) === -1) merged.push(id);
          });
          next.ids = merged;
          grouped.set(key, next);
        }
        if (!previous) grouped.set(key, row);
        else if (previous.isDub && !isDub) keep(row);
        else if (previous.isDub === isDub && episodes > previous.episodes) keep(row);
        else keep(previous);
      });
      const numbered = Array.from(grouped.values()).sort(function (a, b) {
        return a.seasonNumber - b.seasonNumber;
      });
      if (numbered.length) return numbered;
      const subs = loose.filter(function (season) { return !season.isDub; });
      return subs.length ? subs : loose;
    }

    // upNext is { episode, season, fullyWatched } from Crunchyroll's continue-watching slot.
    // Watched count assumes the viewer is moving through the show in season order.
    // A later season without a season list is reported as a position, not a fake total.
    function progressFrom(seasons, upNext) {
      const cleaned = dedupeSeasons(seasons);
      const total = cleaned.reduce(function (sum, season) { return sum + season.episodes; }, 0) || null;
      if (!upNext) return { watched: null, total: total, position: null };
      const episode = numberOrNull(upNext.episode);
      const season = numberOrNull(upNext.season);
      const fully = Boolean(upNext.fullyWatched);
      if (episode == null) return { watched: null, total: total, position: null };
      const position = season != null ? "Season " + season + ", episode " + episode : "Episode " + episode;
      if (!cleaned.length) {
        if (season != null && season > 1) return { watched: null, total: total, position: position };
        return { watched: fully ? episode : Math.max(0, episode - 1), total: total, position: position };
      }
      let before = 0;
      if (season != null) {
        cleaned.forEach(function (item) {
          if (item.seasonNumber != null && item.seasonNumber < season) before += item.episodes;
        });
      }
      let watched = before + (fully ? episode : Math.max(0, episode - 1));
      if (total != null && watched > total) watched = total;
      return { watched: watched, total: total, position: position };
    }

    function headIsWatched(head, durationMs) {
      if (!head) return false;
      if (head.fullyWatched) return true;
      const playhead = numberOrNull(head.playhead);
      const duration = numberOrNull(durationMs);
      if (!duration || playhead == null) return false;
      return playhead >= (duration / 1000) * 0.8;
    }

    // A season or series marked watched counts every episode in it. Otherwise
    // an episode counts when any of its audio-version ids is watched.
    function countWatchedEpisodes(episodes, playheads, scope) {
      const list = episodes || [];
      const byId = new Map();
      (playheads || []).forEach(function (head) {
        if (head && head.id) byId.set(head.id, head);
      });
      const marks = scope || {};
      if (marks.seriesId && headIsWatched(byId.get(marks.seriesId))) return list.length;
      const groups = marks.seasonGroups || (marks.seasonIds || []).map(function (id) {
        return { id: id, ids: [id] };
      });
      const watchedSeasons = new Set();
      groups.forEach(function (group) {
        const ids = group.ids && group.ids.length ? group.ids : [group.id];
        if (ids.some(function (id) { return headIsWatched(byId.get(id)); })) watchedSeasons.add(group.id);
      });
      let watched = 0;
      list.forEach(function (episode) {
        if (episode && episode.seasonId && watchedSeasons.has(episode.seasonId)) {
          watched += 1;
          return;
        }
        const ids = episode && episode.ids && episode.ids.length ? episode.ids : (episode && episode.id ? [episode.id] : []);
        const durationMs = episode && episode.durationMs;
        if (ids.some(function (id) { return headIsWatched(byId.get(id), durationMs); })) watched += 1;
      });
      return watched;
    }

    function formatProgress(progress) {
      if (!progress) return null;
      const watched = numberOrNull(progress.watched);
      const total = numberOrNull(progress.total);
      if (watched != null && total != null) return watched + " / " + total;
      if (watched != null) return watched + " / —";
      if (progress.position) return progress.position;
      if (total != null) return "— / " + total;
      return null;
    }

    function safeHttpUrl(value) {
      if (!value) return null;
      try {
        const url = new URL(String(value), "https://anilist.co");
        if (url.protocol !== "https:" && url.protocol !== "http:") return null;
        return url.href;
      } catch (error) {
        return null;
      }
    }

    function preferredTitle(media) {
      if (!media || !media.title) return null;
      return media.title.english || media.title.userPreferred || media.title.romaji || media.title.native || null;
    }

    function seriesBaseTitle(title) {
      return String(title || "")
        .replace(/\s+(?:\d+(?:st|nd|rd|th)\s+season|season\s+\d+)\b(?:\s+part\s+\d+(?:\s*&\s*part\s+\d+)*)*$/i, "")
        .replace(/\s+part\s+\d+(?:\s*&\s*part\s+\d+)*$/i, "")
        .trim();
    }

    // Later TV seasons are the same series. AniList often has no English title for a new part.
    function englishInstallmentTitle(media, seriesTitle) {
      if (media && media.title && media.title.english) return media.title.english;
      const source = (media && media.title && (media.title.romaji || media.title.userPreferred || media.title.native)) || "";
      const season = source.match(/\b(\d+)(?:st|nd|rd|th)\s+season\b/i) || source.match(/\bseason\s+(\d+)\b/i);
      const partList = source.match(/\bpart\s+\d+/gi) || [];
      const base = seriesBaseTitle(seriesTitle);
      if (!base || (!season && !partList.length)) return preferredTitle(media);
      let title = base;
      if (season) title += " Season " + season[1];
      if (partList.length) {
        title += " Part " + partList.map(function (part) { return part.replace(/\D/g, ""); }).join(" & Part ");
      }
      return title;
    }

    function isSameSeriesSeason(node) {
      const format = node && node.format;
      if (format && ["TV", "TV_SHORT", "ONA"].indexOf(format) === -1) return false;
      const title = [
        node && node.title && node.title.english,
        node && node.title && node.title.romaji,
        node && node.title && node.title.userPreferred,
        node && node.title && node.title.native,
        node && node.name,
      ].filter(Boolean).join(" ");
      return /\b(?:\d+(?:st|nd|rd|th)\s+season|season\s+\d+)\b/i.test(title) || /\bpart\s+\d+\b/i.test(title) || /第\s*\d+\s*期/.test(title);
    }

    function relatedFromAniList(edges) {
      const rows = [];
      (edges || []).forEach(function (edge) {
        const type = edge && edge.relationType;
        const node = edge && edge.node;
        if (!type || RELATION_SKIP.has(type) || !node || node.type !== "ANIME") return;
        if ((type === "SEQUEL" || type === "PREQUEL") && isSameSeriesSeason(node)) return;
        const title = preferredTitle(node) || "Untitled";
        rows.push({
          relation: type,
          label: RELATION_LABEL[type] || "Related",
          title: title,
          anilistUrl: safeHttpUrl(node.siteUrl) || (node.id ? "https://anilist.co/anime/" + node.id : null),
          malUrl: node.idMal ? "https://myanimelist.net/anime/" + node.idMal : null,
          order: RELATION_ORDER.indexOf(type),
        });
      });
      rows.sort(function (a, b) {
        return (a.order < 0 ? 99 : a.order) - (b.order < 0 ? 99 : b.order);
      });
      const seen = new Set();
      return rows.filter(function (row) {
        const key = row.anilistUrl || row.malUrl || row.title;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 12);
    }

    function relatedFromMal(groups) {
      const map = {
        sequel: "SEQUEL",
        prequel: "PREQUEL",
        "side story": "SIDE_STORY",
        "parent story": "PARENT",
        "spin-off": "SPIN_OFF",
        "alternative version": "ALTERNATIVE",
        "alternative setting": "ALTERNATIVE",
        summary: "SUMMARY",
        other: "OTHER",
      };
      const rows = [];
      (groups || []).forEach(function (group) {
        const key = String((group && group.relation) || "").toLowerCase();
        const type = map[key];
        if (!type) return;
        (group.entry || []).forEach(function (entry) {
          if (!entry || String(entry.type || "").toLowerCase() !== "anime") return;
          if ((type === "SEQUEL" || type === "PREQUEL") && isSameSeriesSeason({ name: entry.name })) return;
          rows.push({
            relation: type,
            label: RELATION_LABEL[type] || "Related",
            title: entry.name || "Untitled",
            anilistUrl: null,
            malUrl: safeHttpUrl(entry.url) || (entry.mal_id ? "https://myanimelist.net/anime/" + entry.mal_id : null),
            order: RELATION_ORDER.indexOf(type),
          });
        });
      });
      rows.sort(function (a, b) { return a.order - b.order; });
      return rows.slice(0, 12);
    }

    function buildExternalView(decision, mal, malError) {
      const media = decision && decision.media;
      if (!media && !mal) return null;
      const studios = [];
      function pushStudio(name, url) {
        if (!name) return;
        if (studios.some(function (studio) { return studio.name.toLowerCase() === String(name).toLowerCase(); })) return;
        studios.push({ name: String(name), url: safeHttpUrl(url) });
      }
      if (media) {
        const main = (media.mainStudios && media.mainStudios.nodes) || [];
        const extra = ((media.otherStudios && media.otherStudios.nodes) || []).filter(function (studio) {
          return studio && studio.isAnimationStudio;
        });
        (main.length ? main : extra).forEach(function (studio) {
          pushStudio(studio.name, studio.siteUrl);
        });
      }
      if (!studios.length && mal && Array.isArray(mal.studios)) {
        mal.studios.forEach(function (studio) { pushStudio(studio.name, studio.url); });
      }
      const anilistScore = media ? (numberOrNull(media.weightedScore) ?? numberOrNull(media.averageScore)) : null;
      const rank = media ? pickRank(media.rankings, media.format) : null;
      const malScore = mal ? numberOrNull(mal.score) : null;
      const malRank = mal ? numberOrNull(mal.rank) : null;
      const anilistRelated = media ? relatedFromAniList(media.relations && media.relations.edges) : [];
      const related = anilistRelated.length ? anilistRelated : relatedFromMal(mal && mal.related);
      const anilistId = media && media.id ? media.id : null;
      const malId = (mal && (mal.mal_id || mal.idMal)) || (media && media.idMal) || null;
      const status = media && media.status;
      const nextAt = media && media.nextAiringEpisode && numberOrNull(media.nextAiringEpisode.airingAt);
      return {
        confident: Boolean(decision && decision.confident),
        weak: Boolean(decision && decision.weak),
        score: decision ? decision.score : 0,
        title: preferredTitle(media) || (mal && (mal.title_english || mal.title)) || null,
        format: formatMediaFormat((media && media.format) || (mal && mal.type)),
        anilistId: anilistId,
        malId: malId,
        anilistUrl: anilistId ? "https://anilist.co/anime/" + anilistId : null,
        malUrl: malId ? "https://myanimelist.net/anime/" + malId : safeHttpUrl(mal && mal.url),
        anilistScore: anilistScore,
        anilistRank: rank ? rank.rank : null,
        anilistRankContext: rank ? rank.context : null,
        malScore: malScore && malScore > 0 ? malScore : null,
        malRank: malRank && malRank > 0 ? malRank : null,
        statusAnilist: media ? formatAniListStatus(status) : null,
        statusMal: mal && mal.status ? String(mal.status) : null,
        episodes: numberOrNull(media && media.episodes) ?? numberOrNull(mal && mal.episodes),
        source: formatSource(media && media.source, mal && mal.source),
        studios: studios,
        nextAiringAt: nextAt ? nextAt * 1000 : null,
        nextEpisode: media && media.nextAiringEpisode ? numberOrNull(media.nextAiringEpisode.episode) : null,
        related: related,
        malError: malError || null,
        airing: status === "RELEASING" || status === "NOT_YET_RELEASED" || Boolean(nextAt),
      };
    }

    function extractContentIds(item) {
      const ids = [];
      function push(value) {
        if (typeof value === "string" && value.trim()) ids.push(value.trim());
      }
      if (!item || typeof item !== "object") return ids;
      push(item.content_id);
      push(item.contentId);
      push(item.series_id);
      // Custom-list rows from the content API use id as the series id.
      push(item.id);
      const panel = item.panel || {};
      push(panel.id);
      push(panel.series_id);
      const meta = panel.episode_metadata || panel.series_metadata || {};
      push(meta.series_id);
      push(meta.seriesId);
      return Array.from(new Set(ids));
    }

    function externalTtl(view, ttl) {
      if (!view) return ttl.missMs;
      return view.airing ? ttl.airingMs : ttl.finishedExternalMs;
    }

    // The series menu is labeled "More". "More details" expands the synopsis and is not that menu.
    function malField(html, label) {
      const match = String(html || "").match(new RegExp(label + ":<\\/span>\\s*(?:<a\\b[^>]*>)?([^<]+)", "i"));
      if (!match) return null;
      const value = match[1].replace(/\s+/g, " ").trim();
      if (!value || /^(none|unknown|n\/a)$/i.test(value)) return null;
      return value;
    }

    // Jikan sometimes has no score yet. The public anime page still publishes it.
    function parseMalPage(html, id) {
      const text = String(html || "");
      if (!text) return null;
      const scoreMatch = text.match(/itemprop="ratingValue"[^>]*>\s*([0-9]+(?:\.[0-9]+)?)/i);
      const rankMatch = text.match(/class="numbers ranked"[\s\S]{0,400}?<strong>#([0-9,]+)/i);
      const titleMatch = text.match(/<title>([^<]+)<\/title>/i);
      const studioBlock = text.match(/Studios:<\/span>\s*((?:<a\b[^>]*>[^<]*<\/a>\s*)+)/i);
      const studios = [];
      if (studioBlock) {
        const links = studioBlock[1].matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([^<]+)<\/a>/gi);
        for (const link of links) {
          const name = link[2].replace(/\s+/g, " ").trim();
          if (!name) continue;
          const href = link[1].indexOf("http") === 0 ? link[1] : "https://myanimelist.net" + link[1];
          studios.push({ name: name, url: safeHttpUrl(href) });
        }
      }
      const episodes = numberOrNull(malField(text, "Episodes"));
      const score = scoreMatch ? Number(scoreMatch[1]) : null;
      const rank = rankMatch ? Number(rankMatch[1].replace(/,/g, "")) : null;
      const status = malField(text, "Status");
      const title = titleMatch ? titleMatch[1].replace(/\s*-\s*MyAnimeList\.net\s*$/i, "").trim() : null;
      if (score == null && !status && !title) return null;
      return {
        mal_id: Number(id),
        url: "https://myanimelist.net/anime/" + id,
        title: title,
        title_english: malField(text, "English"),
        score: score,
        rank: rank,
        status: status,
        episodes: episodes,
        source: malField(text, "Source"),
        studios: studios,
      };
    }

    function startSortKey(media) {
      const date = (media && media.startDate) || {};
      const year = numberOrNull(date.year) || numberOrNull(media && media.seasonYear) || 0;
      const month = numberOrNull(date.month) || 0;
      const day = numberOrNull(date.day) || 0;
      return year * 10000 + month * 100 + day;
    }

    // The next main installment among direct sequels. Later start date wins.
    // Spin-offs, prequels, and side stories are not seasons of this series.
    function pickNextSequel(media) {
      const edges = (media && media.relations && media.relations.edges) || [];
      const sequels = [];
      edges.forEach(function (edge) {
        const node = edge && edge.node;
        if (!edge || edge.relationType !== "SEQUEL" || !node || node.type !== "ANIME" || !node.id) return;
        sequels.push(node);
      });
      if (!sequels.length) return null;
      const formatRank = { TV: 0, ONA: 1, TV_SHORT: 2, MOVIE: 3, SPECIAL: 4, OVA: 5, MUSIC: 6 };
      sequels.sort(function (a, b) {
        const byDate = startSortKey(b) - startSortKey(a);
        if (byDate) return byDate;
        const left = formatRank[a.format] == null ? 9 : formatRank[a.format];
        const right = formatRank[b.format] == null ? 9 : formatRank[b.format];
        if (left !== right) return left - right;
        return (b.id || 0) - (a.id || 0);
      });
      return sequels[0];
    }

    function isSeriesMoreLabel(name, exactNames) {
      const normalized = String(name || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (!normalized) return false;
      if (/more\s+details|more\s+info|show\s+more|see\s+more|read\s+more|view\s+more|load\s+more/.test(normalized)) {
        return false;
      }
      if ((exactNames || []).indexOf(normalized) !== -1) return true;
      return /^more(\s+(options|actions|menu))?$/.test(normalized);
    }

    return {
      numberOrNull: numberOrNull,
      normalizeTitle: normalizeTitle,
      cleanPageTitle: cleanPageTitle,
      titleVariants: titleVariants,
      parseSeriesPath: parseSeriesPath,
      watchlistPath: watchlistPath,
      crunchylistPath: crunchylistPath,
      safeSitePath: safeSitePath,
      chooseMatch: chooseMatch,
      cacheState: cacheState,
      formatAniListStatus: formatAniListStatus,
      formatSource: formatSource,
      formatMediaFormat: formatMediaFormat,
      formatCountdown: formatCountdown,
      formatProgress: formatProgress,
      countWatchedEpisodes: countWatchedEpisodes,
      pickRank: pickRank,
      dedupeSeasons: dedupeSeasons,
      progressFrom: progressFrom,
      safeHttpUrl: safeHttpUrl,
      buildExternalView: buildExternalView,
      extractContentIds: extractContentIds,
      externalTtl: externalTtl,
      isSeriesMoreLabel: isSeriesMoreLabel,
      parseMalPage: parseMalPage,
      pickNextSequel: pickNextSequel,
      preferredTitle: preferredTitle,
      englishInstallmentTitle: englishInstallmentTitle,
    };
    /* __LOGIC_END__ */
  })();

  // ---------------------------------------------------------------------------
  // Page session. The etp_rt cookie is HttpOnly; the browser still sends it.
  // A fetch wrapper is only a fallback for the bearer token the page already uses.
  // ---------------------------------------------------------------------------

  const ownAuths = new Set();
  let captured = null;
  const captureWaiters = [];
  let session = null;
  let sessionInflight = null;

  function log() {
    if (!CONFIG.debug) return;
    const args = ["[crunch-info]"].concat([].slice.call(arguments));
    console.info.apply(console, args);
  }

  function pageWindow() {
    try {
      if (typeof unsafeWindow !== "undefined" && unsafeWindow && unsafeWindow.fetch) return unsafeWindow;
    } catch (error) {
      // A locked-down page window still leaves the sandbox fetch, which can call Crunchyroll.
    }
    return window;
  }

  function decodeJwt(token) {
    try {
      const part = String(token || "").split(".")[1];
      if (!part) return null;
      const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
      const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
      const bytes = Uint8Array.from(atob(padded), function (char) { return char.charCodeAt(0); });
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      return null;
    }
  }

  function rememberBearer(value) {
    const match = String(value || "").match(/^Bearer\s+(\S+)/i);
    if (!match) return;
    const authorization = "Bearer " + match[1];
    if (ownAuths.has(authorization)) return;
    const claims = decodeJwt(match[1]) || {};
    const next = {
      authorization: authorization,
      exp: typeof claims.exp === "number" ? claims.exp * 1000 : Date.now() + 4 * 60 * 1000,
      accountId: claims.account_id || claims.etp_user_id || null,
      profileId: claims.profile_id || claims.selected_profile_id || null,
    };
    if (next.exp < Date.now() + 15000) return;
    if (captured && captured.accountId && !next.accountId) return;
    captured = next;
    const waiters = captureWaiters.splice(0);
    waiters.forEach(function (resolve) { resolve(captured); });
  }

  function installNetworkHook() {
    const target = pageWindow();
    if (!target.__crunchInfoHook) {
      const nativeFetch = target.fetch && target.fetch.bind(target);
      if (nativeFetch) {
        target.fetch = function (input, init) {
          try {
            const headers = new target.Headers((init && init.headers) || (input && input.headers) || undefined);
            rememberBearer(headers.get("Authorization"));
          } catch (error) {
            // Header inspection is best-effort. The page request still proceeds.
          }
          return nativeFetch(input, init);
        };
      }
      const prototype = target.XMLHttpRequest && target.XMLHttpRequest.prototype;
      if (prototype && !prototype.__crunchInfoHook) {
        const nativeSet = prototype.setRequestHeader;
        prototype.setRequestHeader = function (name, value) {
          if (String(name).toLowerCase() === "authorization") rememberBearer(value);
          return nativeSet.apply(this, arguments);
        };
        prototype.__crunchInfoHook = true;
      }
      target.__crunchInfoHook = true;
    }
  }

  function deviceId() {
    const key = "crunch-info-device";
    try {
      const existing = sessionStorage.getItem(key);
      if (existing) return existing;
      const created = (window.crypto && crypto.randomUUID && crypto.randomUUID()) || ("web-" + Math.random().toString(16).slice(2));
      sessionStorage.setItem(key, created);
      return created;
    } catch (error) {
      return "crunch-info-web";
    }
  }

  function pageLocale() {
    const lang = (document.documentElement.lang || "").trim();
    if (/^[a-z]{2}-[A-Za-z0-9]{2,8}$/.test(lang)) return lang;
    const prefix = (location.pathname.split("/").filter(Boolean)[0] || "").toLowerCase();
    return CONFIG.localeByPrefix[prefix] || "en-US";
  }

  async function postToken(grant, withDevice) {
    const body = new URLSearchParams();
    body.set("grant_type", grant);
    body.set("scope", "offline_access");
    if (withDevice) {
      body.set("device_type", "web");
      body.set("device_id", deviceId());
    }
    const response = await fetch(CONFIG.endpoints.token, {
      method: "POST",
      credentials: "include",
      headers: {
        Authorization: CONFIG.webClientBasic,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body,
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || !data.access_token) return null;
    const claims = decodeJwt(data.access_token) || {};
    const exp = typeof data.expires_in === "number"
      ? Date.now() + data.expires_in * 1000
      : (typeof claims.exp === "number" ? claims.exp * 1000 : Date.now() + 4 * 60 * 1000);
    return {
      authorization: (data.token_type || "Bearer") + " " + data.access_token,
      exp: exp - 20000,
      accountId: data.account_id || claims.account_id || claims.etp_user_id || null,
      profileId: data.profile_id || claims.profile_id || claims.selected_profile_id || null,
    };
  }

  async function requestToken(grant) {
    const withDevice = await postToken(grant, true);
    if (withDevice) return withDevice;
    return postToken(grant, false);
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch (error) {
      return null;
    }
  }

  async function confirmUser(token) {
    if (!token || !token.authorization) return null;
    ownAuths.add(token.authorization);
    const response = await fetch(CONFIG.endpoints.me, {
      credentials: "include",
      headers: { Authorization: token.authorization, Accept: "application/json" },
    });
    if (!response.ok) return null;
    const body = await readJson(response);
    const accountId = (body && body.account_id) || token.accountId;
    if (!accountId) return null;
    let profileId = token.profileId || null;
    let audioLanguage = (body && body.preferred_content_audio_language) || null;
    try {
      ownAuths.add(token.authorization);
      const profileResponse = await fetch(CONFIG.endpoints.profile, {
        credentials: "include",
        headers: { Authorization: token.authorization, Accept: "application/json" },
      });
      if (profileResponse.ok) {
        const profile = await readJson(profileResponse);
        profileId = (profile && (profile.profile_id || profile.profileId || profile.id)) || profileId;
        audioLanguage = (profile && profile.preferred_content_audio_language) || audioLanguage;
      }
    } catch (error) {
      // Profile is optional. Watchlist calls fall back to the account id.
    }
    return {
      kind: "user",
      authorization: token.authorization,
      exp: token.exp,
      accountId: accountId,
      profileId: profileId,
      audioLanguage: audioLanguage,
    };
  }

  function waitForCaptured(ms) {
    if (captured && captured.accountId && captured.exp > Date.now() + 15000) return Promise.resolve(captured);
    return new Promise(function (resolve) {
      const timer = setTimeout(function () { resolve(null); }, ms);
      captureWaiters.push(function (value) {
        clearTimeout(timer);
        resolve(value && value.accountId ? value : null);
      });
    });
  }

  async function acquireSession() {
    if (captured && captured.accountId && captured.exp > Date.now() + 15000) {
      const confirmed = await confirmUser(captured);
      if (confirmed) return confirmed;
    }
    try {
      const exchanged = await requestToken("etp_rt_cookie");
      const confirmed = await confirmUser(exchanged);
      if (confirmed) return confirmed;
    } catch (error) {
      log("token exchange failed", error && error.message);
    }
    const waited = await waitForCaptured(2000);
    if (waited) {
      const confirmed = await confirmUser(waited);
      if (confirmed) return confirmed;
    }
    try {
      const anonymous = await requestToken("client_id");
      if (anonymous) {
        ownAuths.add(anonymous.authorization);
        return {
          kind: "anonymous",
          authorization: anonymous.authorization,
          exp: anonymous.exp,
          accountId: null,
          profileId: null,
        };
      }
    } catch (error) {
      log("anonymous token failed", error && error.message);
    }
    // A short pause avoids hammering the token endpoint when the viewer is signed out.
    return { kind: "none", authorization: "", exp: Date.now() + 60 * 1000, accountId: null, profileId: null };
  }

  function getSession(force) {
    if (!force && session && session.exp > Date.now() + 15000) return Promise.resolve(session);
    if (!force && sessionInflight) return sessionInflight;
    sessionInflight = acquireSession().then(function (next) {
      session = next;
      return next;
    }).finally(function () {
      sessionInflight = null;
    });
    return sessionInflight;
  }

  function dropSession() {
    session = null;
  }

  // ---------------------------------------------------------------------------
  // Storage and HTTP
  // ---------------------------------------------------------------------------

  const inflight = new Map();
  let jikanChain = Promise.resolve();
  let jikanNextAt = 0;

  function storageGet(key) {
    try {
      if (typeof GM_getValue === "function") {
        const value = GM_getValue(key, null);
        if (value && typeof value === "object") return value;
      }
    } catch (error) {
      log("storage read failed", key);
    }
    // List membership and watch progress stay out of the page's localStorage.
    if (key.indexOf(":lists") !== -1 || key.indexOf(":progress") !== -1) return null;
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      if (typeof GM_setValue === "function") {
        GM_setValue(key, value);
        return;
      }
    } catch (error) {
      log("storage write failed", key);
    }
    if (key.indexOf(":lists") !== -1 || key.indexOf(":progress") !== -1) return;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      // A full quota should not break the panel.
    }
  }

  function storageDelete(key) {
    try {
      if (typeof GM_deleteValue === "function") GM_deleteValue(key);
    } catch (error) {
      log("storage delete failed", key);
    }
    try {
      localStorage.removeItem(key);
    } catch (error) {
      // Ignore a missing or blocked localStorage.
    }
  }

  function singleFlight(key, fn) {
    if (inflight.has(key)) return inflight.get(key);
    const promise = Promise.resolve().then(fn).finally(function () { inflight.delete(key); });
    inflight.set(key, promise);
    return promise;
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function withCache(key, ttl, loader, options) {
    const opts = options || {};
    const entry = storageGet(key);
    const state = Logic.cacheState(entry, Date.now());
    if (!opts.force && state === "fresh") return { data: entry.data, stale: false };
    try {
      const data = await loader();
      const resolved = typeof ttl === "function" ? ttl(data) : ttl;
      const cacheIf = opts.cacheIf || function () { return true; };
      if (cacheIf(data)) storageSet(key, { savedAt: Date.now(), ttl: resolved, data: data });
      return { data: data, stale: false };
    } catch (error) {
      if (!opts.force && entry && entry.data != null && state !== "miss") {
        return { data: entry.data, stale: true, error: error };
      }
      throw error;
    }
  }

  function gmRequest(url, options) {
    const opts = options || {};
    return new Promise(function (resolve, reject) {
      const xhr = typeof GM_xmlhttpRequest === "function"
        ? GM_xmlhttpRequest
        : (typeof GM !== "undefined" && typeof GM.xmlHttpRequest === "function" ? GM.xmlHttpRequest : null);
      if (!xhr) {
        fetch(url, {
          method: opts.method || "GET",
          headers: opts.headers || {},
          body: opts.body || null,
        }).then(async function (response) {
          resolve({ status: response.status, text: await response.text() });
        }).catch(reject);
        return;
      }
      xhr({
        method: opts.method || "GET",
        url: url,
        headers: opts.headers || {},
        data: opts.body || undefined,
        timeout: opts.timeout || CONFIG.requestTimeoutMs,
        anonymous: true,
        onload: function (response) { resolve({ status: response.status, text: response.responseText || "" }); },
        onerror: function () { reject(new Error("Network error")); },
        ontimeout: function () { reject(new Error("Timed out")); },
      });
    });
  }

  async function gmJson(url, options) {
    const response = await gmRequest(url, options);
    let body = null;
    try {
      body = response.text ? JSON.parse(response.text) : null;
    } catch (error) {
      body = null;
    }
    return { status: response.status, body: body };
  }

  function httpError(service, status) {
    const error = new Error(status === 429
      ? service + " is rate-limiting requests."
      : service + " request failed" + (status ? " (" + status + ")." : "."));
    error.status = status || 0;
    return error;
  }

  async function fetchAniListMedia(id) {
    const response = await gmJson(CONFIG.endpoints.anilist, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: ANILIST_FOLLOW, variables: { id: id } }),
    });
    if (response.status === 429) throw httpError("AniList", 429);
    if (response.status < 200 || response.status >= 300) throw httpError("AniList", response.status);
    const media = response.body && response.body.data && response.body.data.Media;
    if (!media) throw new Error("AniList did not return that season.");
    return media;
  }

  async function anilistSearch(search) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await gmJson(CONFIG.endpoints.anilist, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query: ANILIST_SEARCH, variables: { search: search } }),
      });
      if (response.status === 429 && attempt === 0) {
        await sleep(2000);
        continue;
      }
      if (response.status < 200 || response.status >= 300) throw httpError("AniList", response.status);
      const media = response.body && response.body.data && response.body.data.Page && response.body.data.Page.media;
      if (Array.isArray(media)) return media;
      const message = response.body && response.body.errors && response.body.errors[0] && response.body.errors[0].message;
      throw new Error(message || "AniList returned no results.");
    }
    throw httpError("AniList", 429);
  }

  async function jikanGap() {
    const wait = Math.max(0, jikanNextAt - Date.now());
    if (wait) await sleep(wait);
    jikanNextAt = Date.now() + CONFIG.jikanGapMs;
  }

  function jikanGet(path) {
    const run = jikanChain.then(async function () {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await jikanGap();
        const response = await gmJson(CONFIG.endpoints.jikan + path, { timeout: 8000 });
        if ((response.status === 429 || response.status === 503) && attempt === 0) {
          await sleep(1500);
          continue;
        }
        return response;
      }
      return { status: 429, body: null };
    });
    jikanChain = run.then(function () {}, function () {});
    return run;
  }

  function fillPath(template, values) {
    return template.replace(/\{(\w+)\}/g, function (_, key) {
      return encodeURIComponent(values[key] == null ? "" : values[key]);
    });
  }

  async function crFetch(path, query, auth, signal) {
    const url = new URL(path, location.origin);
    Object.keys(query || {}).forEach(function (key) {
      if (query[key] != null && query[key] !== "") url.searchParams.set(key, query[key]);
    });
    if (auth) ownAuths.add(auth);
    const response = await fetch(url.pathname + url.search, {
      credentials: "include",
      headers: {
        Accept: "application/json",
        Authorization: auth || "",
      },
      signal: signal,
    });
    const body = await readJson(response);
    return { status: response.status, ok: response.ok, body: body };
  }

  function unwrapList(payload) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.items)) return payload.items;
    return [];
  }

  function unwrapOne(payload) {
    if (!payload || typeof payload !== "object") return null;
    if (Array.isArray(payload.data)) return payload.data[0] || null;
    if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) return payload.data;
    if (payload.id || payload.title || payload.panel || payload.name) return payload;
    return null;
  }

  function accountCandidates(user) {
    return Array.from(new Set([user.accountId, user.profileId].filter(Boolean)));
  }

  // Try the account id first. Some profiles answer on the profile id instead,
  // and a wrong id often comes back as an empty 200 rather than a 404.
  async function crUserGet(template, query, signal) {
    let current = await getSession();
    if (current.kind !== "user") return { signedOut: true, hits: [] };
    const hits = [];
    for (let pass = 0; pass < 2; pass += 1) {
      let unauthorized = false;
      for (const account of accountCandidates(current)) {
        const response = await crFetch(fillPath(template, { account: account }), query, current.authorization, signal);
        if (response.status === 401 && pass === 0) {
          unauthorized = true;
          break;
        }
        hits.push({ account: account, status: response.status, body: response.body });
      }
      if (!unauthorized) break;
      dropSession();
      current = await getSession(true);
      if (current.kind !== "user") return { signedOut: true, hits: hits };
    }
    return { signedOut: false, hits: hits };
  }

  // ---------------------------------------------------------------------------
  // Loaders
  // ---------------------------------------------------------------------------

  function uniqueTitles(values) {
    const out = [];
    values.forEach(function (value) {
      const cleaned = Logic.cleanPageTitle(value || "");
      if (!cleaned) return;
      const key = Logic.normalizeTitle(cleaned);
      if (!key) return;
      if (!out.some(function (existing) { return Logic.normalizeTitle(existing) === key; })) out.push(cleaned);
    });
    return out;
  }

  function findSeriesHeading() {
    const root = document.querySelector("main") || document.body;
    if (!root) return null;
    return root.querySelector("[data-t='series-title'], [data-t='hero-heading'], h1");
  }

  function collectTitles(extra) {
    const values = [];
    const heading = findSeriesHeading();
    if (heading) values.push(heading.textContent || "");
    const og = document.querySelector("meta[property='og:title']");
    if (og) values.push(og.getAttribute("content") || "");
    values.push(document.title || "");
    if (extra) values.push(extra);
    return uniqueTitles(values);
  }

  function malCandidate(item) {
    return {
      id: item.mal_id,
      idMal: item.mal_id,
      popularity: item.members || item.popularity || 0,
      format: item.type || null,
      title: {
        romaji: item.title || null,
        english: item.title_english || null,
        native: item.title_japanese || null,
        userPreferred: item.title_english || item.title || null,
      },
      synonyms: Array.isArray(item.title_synonyms) ? item.title_synonyms : [],
      externalLinks: [],
      fromMalSearch: true,
    };
  }

  async function fetchMalPage(id) {
    const response = await gmRequest("https://myanimelist.net/anime/" + encodeURIComponent(id), {
      headers: { Accept: "text/html" },
      timeout: 12000,
    });
    if (response.status < 200 || response.status >= 300) return null;
    return Logic.parseMalPage(response.text, id);
  }

  function withPageScore(jikan, page) {
    if (!page) return jikan;
    if (!jikan) return page;
    const jikanScore = Number(jikan.score);
    return Object.assign({}, jikan, {
      score: jikanScore > 0 ? jikan.score : page.score,
      rank: jikan.rank > 0 ? jikan.rank : page.rank,
      status: jikan.status || page.status,
      episodes: jikan.episodes || page.episodes,
      source: jikan.source || page.source,
      studios: jikan.studios && jikan.studios.length ? jikan.studios : page.studios,
      title_english: jikan.title_english || page.title_english,
      url: jikan.url || page.url,
    });
  }

  async function fetchMalById(id) {
    let jikan = null;
    try {
      const response = await jikanGet("/anime/" + encodeURIComponent(id));
      if (response.status >= 200 && response.status < 300 && response.body && response.body.data) {
        jikan = response.body.data;
      }
    } catch (error) {
      log("jikan anime failed", error && error.message);
    }
    if (jikan && Number(jikan.score) > 0) return jikan;
    const page = await fetchMalPage(id);
    const merged = withPageScore(jikan, page);
    if (merged && (Number(merged.score) > 0 || merged.status)) return merged;
    if (!jikan && !page) throw httpError("MyAnimeList", 0);
    return merged;
  }

  async function fetchMalRelations(id) {
    try {
      const response = await jikanGet("/anime/" + encodeURIComponent(id) + "/relations");
      if (response.status >= 200 && response.status < 300 && response.body && Array.isArray(response.body.data)) {
        return response.body.data;
      }
    } catch (error) {
      log("mal relations skipped", error && error.message);
    }
    return [];
  }

  async function latestAnilistSeason(media, signal) {
    let latest = media;
    const seen = {};
    for (let hop = 0; hop < 12; hop += 1) {
      if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (!latest || !latest.id || seen[latest.id]) break;
      seen[latest.id] = true;
      const next = Logic.pickNextSequel(latest);
      if (!next) break;
      try {
        latest = await fetchAniListMedia(next.id);
      } catch (error) {
        log("latest season lookup failed", error && error.message);
        if (next.status) latest = next;
        break;
      }
    }
    return latest || media;
  }

  async function latestMalSeason(mal, signal) {
    let current = mal;
    const seen = {};
    for (let hop = 0; hop < 6; hop += 1) {
      if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
      const id = current && (current.mal_id || current.idMal);
      if (!id || seen[id]) break;
      seen[id] = true;
      let groups = current.related;
      if (!groups) groups = await fetchMalRelations(id);
      const sequels = [];
      (groups || []).forEach(function (group) {
        if (String((group && group.relation) || "").toLowerCase() !== "sequel") return;
        (group.entry || []).forEach(function (entry) {
          if (entry && String(entry.type || "").toLowerCase() === "anime" && entry.mal_id) sequels.push(entry);
        });
      });
      if (!sequels.length) break;
      sequels.sort(function (a, b) { return b.mal_id - a.mal_id; });
      const next = await fetchMalById(sequels[0].mal_id);
      if (!next) break;
      if (!next.related) next.related = await fetchMalRelations(next.mal_id);
      current = next;
    }
    return current || mal;
  }

  async function applySeriesStatus(view, media, mal, signal) {
    if (!view) return view;
    if (media && !media.fromMalSearch) {
      const latest = await latestAnilistSeason(media, signal);
      const same = !latest || latest.id === media.id;
      if (latest && latest.status) view.statusAnilist = Logic.formatAniListStatus(latest.status);
      view.latestSeasonTitle = same ? null : Logic.englishInstallmentTitle(latest, Logic.preferredTitle(media));
      view.airing = !!(latest && (latest.status === "RELEASING" || latest.status === "NOT_YET_RELEASED"));
      const latestMalId = latest && latest.idMal;
      if (!latestMalId) {
        if (!same) view.statusMal = null;
        return view;
      }
      if (mal && Number(mal.mal_id || mal.idMal) === Number(latestMalId) && mal.status) {
        view.statusMal = String(mal.status);
        return view;
      }
      try {
        const latestMal = await fetchMalById(latestMalId);
        view.statusMal = latestMal && latestMal.status ? String(latestMal.status) : null;
      } catch (error) {
        if (!same) view.statusMal = null;
        log("latest mal status skipped", error && error.message);
      }
      return view;
    }
    if (mal) {
      const latestMal = await latestMalSeason(mal, signal);
      const same = Number(latestMal && (latestMal.mal_id || latestMal.idMal)) === Number(mal.mal_id || mal.idMal);
      if (!same && latestMal) {
        if (latestMal.status) view.statusMal = String(latestMal.status);
        view.latestSeasonTitle = Logic.englishInstallmentTitle({
          title: {
            english: latestMal.title_english || null,
            romaji: latestMal.title || null,
            userPreferred: latestMal.title || null,
          },
        }, latestMal.title_english || null);
        const text = String(latestMal.status || "");
        view.airing = /airing|not yet aired/i.test(text);
      }
    }
    return view;
  }

  async function searchExternal(route, titles, signal) {
    const scoreTitles = titles.slice();
    if (route.slug) scoreTitles.push(route.slug.replace(/-/g, " "));
    const queries = [];
    titles.forEach(function (title) {
      Logic.titleVariants(title).forEach(function (variant) {
        const key = Logic.normalizeTitle(variant);
        if (key && !queries.some(function (existing) { return Logic.normalizeTitle(existing) === key; })) queries.push(variant);
      });
    });
    const limited = queries.slice(0, 2);
    let pool = [];
    let decision = null;
    let anilistError = null;
    for (const query of limited) {
      if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const found = await anilistSearch(query);
        found.forEach(function (media) {
          if (media && !pool.some(function (existing) { return existing.id === media.id; })) pool.push(media);
        });
        decision = Logic.chooseMatch(pool, { titles: scoreTitles, seriesId: route.id, slug: route.slug }, CONFIG.match);
        log("anilist", query, decision && { score: decision.score, confident: decision.confident, id: decision.media.id });
        if (decision && decision.confident) break;
      } catch (error) {
        anilistError = error;
        log("anilist search failed", error && error.message);
        break;
      }
    }

    if (decision && !decision.media.fromMalSearch) {
      let mal = null;
      let malError = null;
      if (decision.media.idMal) {
        try {
          mal = await fetchMalById(decision.media.idMal);
        } catch (error) {
          malError = error.message || "MyAnimeList is unavailable.";
        }
      }
      const view = Logic.buildExternalView(decision, mal, malError);
      return applySeriesStatus(view, decision.media, mal, signal);
    }

    let malResults = [];
    try {
      const query = limited[0] || titles[0];
      if (query) {
        const response = await jikanGet("/anime?q=" + encodeURIComponent(query) + "&limit=5&sfw=true");
        if (response.status >= 200 && response.status < 300 && response.body && Array.isArray(response.body.data)) {
          malResults = response.body.data;
        } else if (!anilistError) {
          throw httpError("MyAnimeList", response.status);
        }
      }
    } catch (error) {
      if (anilistError) throw anilistError;
      throw error;
    }

    const malDecision = Logic.chooseMatch(
      malResults.map(malCandidate),
      { titles: scoreTitles, seriesId: route.id, slug: route.slug },
      CONFIG.match
    );
    if (!malDecision) {
      if (anilistError && !pool.length) throw anilistError;
      return null;
    }
    const full = await fetchMalById(malDecision.media.idMal);
    if (!full) return null;
    full.related = await fetchMalRelations(full.mal_id);
    const view = Logic.buildExternalView(
      { media: null, confident: malDecision.confident, weak: malDecision.weak, score: malDecision.score },
      full,
      null
    );
    return applySeriesStatus(view, null, full, signal);
  }

  function loadExternal(route, titles, force, signal) {
    const key = CONFIG.cachePrefix + "external5:" + route.id;
    return singleFlight(key + (force ? ":force" : ""), function () {
      return withCache(key, function (view) {
        return Logic.externalTtl(view, CONFIG.ttl);
      }, function () {
        return searchExternal(route, titles, signal);
      }, {
        force: force,
        cacheIf: function (view) {
          // Don't keep a failed MyAnimeList lookup; the page fallback should run again.
          return !(view && view.malId && view.malScore == null && view.malError);
        },
      });
    });
  }

  function seriesIncluded(payload, seriesId) {
    const items = unwrapList(payload);
    if (!items.length) return false;
    const wanted = String(seriesId).toLowerCase();
    for (const item of items) {
      const ids = Logic.extractContentIds(item);
      if (ids.some(function (id) { return id.toLowerCase() === wanted; })) return true;
    }
    return false;
  }

  async function loadLists(route, force, signal) {
    const user = await getSession();
    if (user.kind !== "user") return { signedOut: true };
    const key = CONFIG.cachePrefix + "lists2:" + user.accountId + ":" + route.id;
    return singleFlight(key + (force ? ":force" : ""), function () {
      return withCache(key, CONFIG.ttl.listsMs, async function () {
        const locale = pageLocale();
        const watch = await crUserGet(CONFIG.endpoints.watchlist, { content_ids: route.id, locale: locale }, signal);
        if (watch.signedOut) return { signedOut: true };
        const watchOk = watch.hits.filter(function (hit) { return hit.status >= 200 && hit.status < 300; });
        const watchlist = watchOk.some(function (hit) { return seriesIncluded(hit.body, route.id); });
        const watchlistError = watchOk.length ? null : "Couldn't load your Watchlist.";

        let listTemplate = CONFIG.endpoints.customLists;
        let listHits = await crUserGet(listTemplate, { locale: locale }, signal);
        let okLists = listHits.hits.filter(function (hit) { return hit.status >= 200 && hit.status < 300; });
        if (!okLists.length) {
          listTemplate = CONFIG.endpoints.customListsFallback;
          listHits = await crUserGet(listTemplate, { locale: locale }, signal);
          okLists = listHits.hits.filter(function (hit) { return hit.status >= 200 && hit.status < 300; });
        }
        if (listHits.signedOut) return { signedOut: true, watchlist: watchOk.length ? watchlist : null, watchlistError: watchlistError };
        if (!okLists.length) {
          const forbidden = listHits.hits.some(function (hit) { return hit.status === 403; });
          return {
            signedOut: false,
            watchlist: watchOk.length ? watchlist : null,
            watchlistError: watchlistError,
            crunchylists: null,
            hasAnyCrunchylist: null,
            crunchylistError: forbidden
              ? "Crunchylists aren't available for this account."
              : "Couldn't load your Crunchylists.",
          };
        }
        okLists.sort(function (a, b) { return unwrapList(b.body).length - unwrapList(a.body).length; });
        const lists = unwrapList(okLists[0].body);
        const account = okLists[0].account;
        const memberships = [];
        let itemErrors = 0;
        let attempted = 0;
        function rememberList(id, title) {
          const listId = String(id);
          if (memberships.some(function (entry) { return entry.id === listId; })) return;
          memberships.push({ id: listId, title: title });
        }
        for (const list of lists.slice(0, 10)) {
          const id = list.list_id || list.id;
          const title = list.title || list.name || "Untitled list";
          if (!id) continue;
          attempted += 1;
          const authNow = (session && session.authorization) || user.authorization;
          const itemsResponse = await crFetch(
            fillPath(listTemplate + "/{list}", { account: account, list: id }),
            { locale: locale, page: "1", page_size: "100" },
            authNow,
            signal
          );
          if (itemsResponse.status === 404 && listTemplate !== CONFIG.endpoints.customListsFallback) {
            const fallback = await crFetch(
              fillPath(CONFIG.endpoints.customListsFallback + "/{list}", { account: account, list: id }),
              { locale: locale, page: "1", page_size: "100" },
              authNow,
              signal
            );
            if (fallback.ok && seriesIncluded(fallback.body, route.id)) rememberList(id, title);
            else if (!fallback.ok) itemErrors += 1;
            continue;
          }
          if (!itemsResponse.ok) {
            itemErrors += 1;
            continue;
          }
          if (seriesIncluded(itemsResponse.body, route.id)) rememberList(id, title);
        }
        return {
          signedOut: false,
          watchlist: watchOk.length ? watchlist : null,
          watchlistError: watchlistError,
          crunchylists: memberships,
          hasAnyCrunchylist: lists.length > 0,
          crunchylistError: attempted > 0 && itemErrors === attempted && !memberships.length
            ? "Couldn't read Crunchylist items."
            : null,
        };
      }, { force: force });
    });
  }

  function collectVersionIds(record) {
    const ids = [];
    function add(value) {
      if (typeof value === "string" && value && ids.indexOf(value) === -1) ids.push(value);
    }
    if (!record) return ids;
    add(record.id);
    add(record.guid);
    (record.versions || []).forEach(function (version) {
      if (!version) return;
      add(version.guid);
      add(version.id);
      add(version.media_guid);
      add(version.media_id);
    });
    return ids;
  }

  function parseSeasons(payload) {
    return unwrapList(payload).map(function (season) {
      return {
        seasonNumber: Logic.numberOrNull(season.season_number != null ? season.season_number : season.seasonNumber),
        episodes: Logic.numberOrNull(
          season.number_of_episodes != null ? season.number_of_episodes : (season.episode_count != null ? season.episode_count : season.episodeCount)
        ),
        title: season.title || season.name || "",
        id: season.id || null,
        ids: collectVersionIds(season),
      };
    }).filter(function (season) { return season.episodes != null; });
  }

  function collectEpisodeIds(episode, meta) {
    const ids = [];
    function add(value) {
      if (typeof value === "string" && value && ids.indexOf(value) === -1) ids.push(value);
    }
    add(episode.id);
    add(episode.guid);
    add(meta.id);
    (episode.versions || meta.versions || []).forEach(function (version) {
      if (!version) return;
      add(version.guid);
      add(version.id);
      add(version.media_guid);
      add(version.media_id);
    });
    return ids;
  }

  function parseEpisodes(payload) {
    return unwrapList(payload).map(function (episode) {
      const meta = episode.episode_metadata || {};
      const ids = collectEpisodeIds(episode, meta);
      return {
        id: ids[0] || null,
        ids: ids,
        durationMs: Logic.numberOrNull(episode.duration_ms != null ? episode.duration_ms : meta.duration_ms),
        fullyWatched: Boolean(episode.fully_watched || meta.fully_watched),
        playhead: Logic.numberOrNull(
          episode.playhead && typeof episode.playhead === "object" ? episode.playhead.playhead : episode.playhead
        ),
      };
    }).filter(function (episode) { return episode.id; });
  }

  function parsePlayheads(payload) {
    const list = unwrapList(payload);
    const rows = list.length ? list : (
      payload && Array.isArray(payload.playheads) ? payload.playheads : []
    );
    return rows.map(function (item) {
      const nested = item.playhead && typeof item.playhead === "object" ? item.playhead : null;
      return {
        id: item.content_id || item.id || (nested && nested.content_id) || null,
        playhead: Logic.numberOrNull(nested ? nested.playhead : item.playhead),
        fullyWatched: Boolean(
          (nested && (nested.fully_watched || nested.fullyWatched))
          || item.fully_watched
          || item.fullyWatched
        ),
      };
    }).filter(function (item) { return item.id; });
  }

  async function fetchPlayheadChunk(account, ids, auth, signal) {
    const path = fillPath(CONFIG.endpoints.playheads, { account: account });
    const joined = await crFetch(path, { content_ids: ids.join(","), locale: pageLocale() }, auth, signal);
    if (joined.ok) return parsePlayheads(joined.body);
    const url = new URL(path, location.origin);
    ids.forEach(function (id) { url.searchParams.append("content_ids", id); });
    url.searchParams.set("locale", pageLocale());
    ownAuths.add(auth);
    const response = await fetch(url.pathname + url.search, {
      credentials: "include",
      headers: { Accept: "application/json", Authorization: auth },
      signal: signal,
    });
    const body = await readJson(response);
    if (!response.ok) return [];
    return parsePlayheads(body);
  }

  async function playheadsFor(accountId, ids, auth, signal) {
    const unique = [];
    (ids || []).forEach(function (id) {
      if (id && unique.indexOf(id) === -1) unique.push(id);
    });
    const heads = [];
    for (let index = 0; index < unique.length; index += 25) {
      const part = await fetchPlayheadChunk(accountId, unique.slice(index, index + 25), auth, signal);
      part.forEach(function (head) { heads.push(head); });
    }
    return heads;
  }

  async function countFromPlayheads(seasons, seriesId, auth, accountId, signal) {
    const chosen = Logic.dedupeSeasons(seasons).filter(function (season) { return season.id; });
    const planned = chosen.reduce(function (sum, season) { return sum + season.episodes; }, 0);
    if (!chosen.length || planned > 400) return null;
    const episodes = [];
    for (const season of chosen) {
      const response = await crFetch(
        fillPath(CONFIG.endpoints.seasonEpisodes, { id: season.id }),
        { locale: pageLocale() },
        auth,
        signal
      );
      if (!response.ok) return null;
      parseEpisodes(response.body).forEach(function (episode) {
        episode.seasonId = season.id;
        episodes.push(episode);
      });
    }
    if (!episodes.length) return null;
    const scope = {
      seriesId: seriesId,
      seasonGroups: chosen.map(function (season) {
        return { id: season.id, ids: season.ids && season.ids.length ? season.ids : [season.id] };
      }),
    };
    const inline = [];
    episodes.forEach(function (episode) {
      if (!episode.fullyWatched && episode.playhead == null) return;
      inline.push({ id: episode.id, playhead: episode.playhead, fullyWatched: episode.fullyWatched });
    });
    // Episode ids first. A season or series marked watched is a separate playhead.
    const seasonVersionIds = [];
    scope.seasonGroups.forEach(function (group) {
      (group.ids || []).forEach(function (id) {
        if (seasonVersionIds.indexOf(id) === -1) seasonVersionIds.push(id);
      });
    });
    const primaryIds = episodes.map(function (episode) { return episode.id; }).concat(seasonVersionIds);
    if (seriesId) primaryIds.push(seriesId);
    const primaryHeads = accountId ? await playheadsFor(accountId, primaryIds, auth, signal) : [];
    const heads = primaryHeads.length ? primaryHeads : inline;
    let watched = Logic.countWatchedEpisodes(episodes, heads, scope);
    const extraIds = [];
    episodes.forEach(function (episode) {
      (episode.ids || []).forEach(function (id) {
        if (id !== episode.id && extraIds.indexOf(id) === -1) extraIds.push(id);
      });
    });
    if (accountId && extraIds.length && watched < episodes.length) {
      const extraHeads = await playheadsFor(accountId, extraIds, auth, signal);
      const next = Logic.countWatchedEpisodes(episodes, heads.concat(extraHeads), scope);
      if (next > watched) watched = next;
    }
    // The series page links to the audio version on screen. That id can differ
    // from the catalog id, which is why one episode was stuck uncounted.
    const pageCards = collectEpisodeCards();
    if (pageCards.length && watched < episodes.length) {
      let pageWatched = pageCards.filter(function (card) { return card.watched; }).length;
      if (accountId) {
        const pageHeads = await playheadsFor(accountId, pageCards.map(function (card) { return card.id; }), auth, signal);
        const fromLinks = Logic.countWatchedEpisodes(pageCards.map(function (card) { return { id: card.id }; }), pageHeads);
        if (fromLinks > pageWatched) pageWatched = fromLinks;
      }
      if (pageWatched > watched) watched = Math.min(pageWatched, episodes.length);
    }
    return { watched: watched, total: episodes.length };
  }

  function cardLooksWatched(node) {
    if (!node) return false;
    if (/\bwatched\b/i.test(node.innerText || "")) return true;
    const labeled = node.querySelectorAll("[aria-label], [title], img[alt], svg title");
    for (let index = 0; index < labeled.length; index += 1) {
      const el = labeled[index];
      const bits = [
        el.getAttribute && el.getAttribute("aria-label"),
        el.getAttribute && el.getAttribute("title"),
        el.getAttribute && el.getAttribute("alt"),
        el.textContent,
      ];
      if (bits.some(function (value) { return /\bwatched\b/i.test(String(value || "")); })) return true;
    }
    const styled = node.querySelectorAll("[style]");
    for (let index = 0; index < styled.length; index += 1) {
      const el = styled[index];
      const style = el.getAttribute("style") || "";
      const cls = String(el.className || "");
      if (/progress/i.test(cls) && (/width:\s*100%/.test(style) || /scaleX\(\s*1(?:\.0+)?\s*\)/.test(style))) return true;
    }
    return false;
  }

  function collectEpisodeCards() {
    const found = [];
    const seen = new Set();
    document.querySelectorAll("a[href*='/watch/']").forEach(function (link) {
      const id = watchIdFromHref(link.getAttribute("href"));
      if (!id || seen.has(id)) return;
      seen.add(id);
      let node = link;
      for (let depth = 0; depth < 6 && node.parentElement; depth += 1) {
        if (node.parentElement.querySelectorAll("a[href*='/watch/']").length !== 1) break;
        node = node.parentElement;
      }
      found.push({ id: id, node: node, watched: cardLooksWatched(node) });
    });
    if (found.length < 2) return found;
    let best = null;
    let bestCount = 0;
    let bestSize = Infinity;
    found.forEach(function (card) {
      let node = card.node;
      for (let depth = 0; depth < 10 && node && node !== document.body; depth += 1) {
        const count = node.querySelectorAll("a[href*='/watch/']").length;
        const size = node.querySelectorAll("*").length;
        if (count >= 2 && (count > bestCount || (count === bestCount && size < bestSize))) {
          best = node;
          bestCount = count;
          bestSize = size;
        }
        node = node.parentElement;
      }
    });
    if (!best) return found;
    // Prefer the episode list over a larger region that also contains the hero play button.
    const listCount = best.querySelectorAll("a[href*='/watch/']").length;
    let tighter = best;
    let tighterSize = bestSize;
    found.forEach(function (card) {
      let node = card.node;
      for (let depth = 0; depth < 10 && node && node !== document.body; depth += 1) {
        const count = node.querySelectorAll("a[href*='/watch/']").length;
        const size = node.querySelectorAll("*").length;
        if (count >= listCount - 1 && count >= 2 && size < tighterSize) {
          tighter = node;
          tighterSize = size;
        }
        node = node.parentElement;
      }
    });
    return found.filter(function (card) { return tighter.contains(card.node); });
  }

  function watchIdFromHref(href) {
    const match = String(href || "").match(/\/watch\/([^/?#]+)/);
    return match && match[1];
  }

  function pageWatchedCount() {
    const cards = collectEpisodeCards();
    if (!cards.length) return null;
    let watched = 0;
    cards.forEach(function (card) { if (card.watched) watched += 1; });
    return { watched: watched, total: cards.length };
  }

  function parseUpNext(payload) {
    const item = unwrapOne(payload);
    if (!item) return null;
    const panel = item.panel || {};
    const meta = panel.episode_metadata || item.episode_metadata || {};
    const episode = Logic.numberOrNull(meta.episode_number != null ? meta.episode_number : (meta.episode != null ? meta.episode : item.episode_number));
    const seasonNumber = Logic.numberOrNull(meta.season_number != null ? meta.season_number : item.season_number);
    if (episode == null && seasonNumber == null) return null;
    return {
      episode: episode,
      season: seasonNumber,
      fullyWatched: Boolean(item.fully_watched != null ? item.fully_watched : panel.fully_watched),
    };
  }

  async function loadSeasons(seriesId, auth, force, signal) {
    const key = CONFIG.cachePrefix + "seasons:" + seriesId + ":" + pageLocale();
    const result = await withCache(key, CONFIG.ttl.seasonsMs, async function () {
      const response = await crFetch(
        fillPath(CONFIG.endpoints.seasons, { id: seriesId }),
        { locale: pageLocale() },
        auth,
        signal
      );
      if (!response.ok) throw httpError("Crunchyroll", response.status);
      return parseSeasons(response.body);
    }, {
      force: force,
      cacheIf: function (rows) { return Array.isArray(rows) && rows.length > 0; },
    });
    return result.data || [];
  }

  async function loadSeriesTitle(seriesId, auth, signal) {
    try {
      const response = await crFetch(
        fillPath(CONFIG.endpoints.series, { id: seriesId }),
        { locale: pageLocale() },
        auth,
        signal
      );
      if (!response.ok) return null;
      const item = unwrapOne(response.body);
      return item && (item.title || item.name) || null;
    } catch (error) {
      return null;
    }
  }

  async function loadProgress(route, force, signal) {
    const user = await getSession();
    const auth = user.authorization || "";
    if (user.kind !== "user") {
      let total = null;
      try {
        const seasons = auth ? await loadSeasons(route.id, auth, force, signal) : [];
        total = Logic.progressFrom(seasons, null).total;
      } catch (error) {
        total = null;
      }
      return { signedOut: true, watched: null, total: total, position: null, error: null };
    }
    const key = CONFIG.cachePrefix + "progress6:" + user.accountId + ":" + route.id;
    return singleFlight(key + (force ? ":force" : ""), function () {
      return withCache(key, CONFIG.ttl.progressMs, async function () {
        let seasons = [];
        let seasonError = null;
        try {
          seasons = await loadSeasons(route.id, user.authorization, force, signal);
        } catch (error) {
          seasonError = error;
        }
        let upNext = null;
        try {
          const response = await crFetch(
            fillPath(CONFIG.endpoints.upNext, { id: route.id }),
            { locale: pageLocale() },
            user.authorization,
            signal
          );
          if (response.ok) upNext = parseUpNext(response.body);
        } catch (error) {
          if (!seasons.length) throw error;
        }
        const progress = Logic.progressFrom(seasons, upNext);
        // A finished series has no up-next episode, so count episodes marked watched.
        try {
          const counted = await countFromPlayheads(seasons, route.id, user.authorization, user.accountId, signal);
          if (counted) {
            progress.watched = counted.watched;
            progress.total = counted.total || progress.total;
          }
        } catch (error) {
          log("playhead count skipped", error && error.message);
        }
        return {
          signedOut: false,
          watched: progress.watched,
          total: progress.total,
          position: progress.position,
          error: seasonError && progress.watched == null ? "Couldn't load episode progress." : null,
        };
      }, { force: force });
    });
  }

  // ---------------------------------------------------------------------------
  // Panel
  // ---------------------------------------------------------------------------

  const UI = {
    route: null,
    button: null,
    panel: null,
    backdrop: null,
    open: false,
    loadGen: 0,
    abort: null,
    fallbackTimer: 0,
    clock: 0,
    external: null,
  };

  const CSS = `
    .crunch-info-btn, .crunch-info-panel, .crunch-info-panel * { box-sizing: border-box; }
    .crunch-info-btn {
      --ci-outline: #ff640a;
      --ci-outline-border: #ff640a;
      --ci-fill: #ff640a;
      --ci-fill-text: #000;
      --ci-rest: rgba(0, 0, 0, 0.45);
      appearance: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      align-self: center;
      height: 40px;
      margin: 0 8px 0 0;
      padding: 0 14px;
      border: 2px solid var(--ci-outline-border);
      border-radius: 4px;
      background: var(--ci-rest);
      color: var(--ci-outline);
      font: 700 13px/1 inherit;
      letter-spacing: 0.08em;
      white-space: nowrap;
      cursor: pointer;
      vertical-align: middle;
    }
    .crunch-info-btn:hover {
      background: var(--ci-rest);
      border-color: var(--ci-outline-border);
      color: var(--ci-outline);
      filter: brightness(1.12);
    }
    .crunch-info-btn[aria-expanded="true"],
    .crunch-info-btn.is-floating[aria-expanded="true"],
    .crunch-info-btn.is-pinned[aria-expanded="true"] {
      background: var(--ci-fill);
      border-color: var(--ci-fill);
      color: var(--ci-fill-text);
      filter: none;
    }
    .crunch-info-btn:focus-visible { outline: 2px solid var(--ci-outline); outline-offset: 2px; }
    .crunch-info-btn.is-floating {
      position: fixed;
      z-index: 2147482000;
      top: calc(72px + env(safe-area-inset-top));
      right: 12px;
      margin: 0;
      background: var(--ci-rest);
    }
    .crunch-info-btn.is-pinned {
      position: fixed;
      z-index: 2147482000;
      margin: 0;
      background: var(--ci-rest);
    }
    .crunch-info-backdrop, .crunch-info-panel {
      position: fixed;
      z-index: 2147483000;
    }
    .crunch-info-backdrop {
      inset: 0;
      background: rgba(0, 0, 0, 0.55);
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.24s ease;
    }
    .crunch-info-backdrop.is-open { opacity: 1; pointer-events: auto; }
    .crunch-info-panel {
      top: 0;
      right: 0;
      width: min(400px, 100vw);
      height: 100vh;
      height: 100dvh;
      display: flex;
      flex-direction: column;
      background: #141519;
      color: #f2f2f2;
      color-scheme: dark;
      border-left: 1px solid rgba(255, 255, 255, 0.08);
      box-shadow: -16px 0 40px rgba(0, 0, 0, 0.45);
      transform: translateX(100%);
      transition: transform 0.24s ease;
      font: 14px/1.45 inherit;
    }
    .crunch-info-panel.is-open { transform: translateX(0); }
    .crunch-info-head {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: calc(16px + env(safe-area-inset-top)) 16px 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      border-top: 3px solid #f47521;
    }
    .crunch-info-head h2 {
      margin: 0;
      font-size: 18px;
      line-height: 1.25;
      font-weight: 700;
    }
    .crunch-info-match, .crunch-info-muted { color: #a4a7b0; font-size: 12px; }
    .crunch-info-warn { color: #f47521; font-size: 12px; margin-top: 4px; }
    .crunch-info-head-actions { display: flex; gap: 6px; margin-left: auto; }
    .crunch-info-text, .crunch-info-close {
      appearance: none;
      border: 0;
      background: transparent;
      color: #f2f2f2;
      cursor: pointer;
      font: inherit;
    }
    .crunch-info-text { color: #a4a7b0; font-size: 12px; padding: 6px; }
    .crunch-info-text:hover, .crunch-info-close:hover { color: #f47521; }
    .crunch-info-close { font-size: 22px; line-height: 1; padding: 2px 6px; }
    .crunch-info-body {
      overflow: auto;
      padding: 8px 16px calc(20px + env(safe-area-inset-bottom));
    }
    .crunch-info-panel details { border-bottom: 1px solid rgba(255, 255, 255, 0.08); padding: 4px 0 8px; }
    .crunch-info-panel summary {
      cursor: pointer;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #d7d8de;
      padding: 10px 0;
      list-style: none;
    }
    .crunch-info-panel summary::-webkit-details-marker { display: none; }
    .crunch-info-panel summary::before {
      content: "";
      display: inline-block;
      width: 6px;
      height: 6px;
      margin-right: 8px;
      border-right: 2px solid #f47521;
      border-bottom: 2px solid #f47521;
      transform: rotate(-45deg);
      vertical-align: 1px;
    }
    .crunch-info-panel details[open] summary::before { transform: rotate(45deg); }
    .crunch-info-row { display: grid; grid-template-columns: 112px 1fr; gap: 8px; padding: 5px 0; }
    .crunch-info-label { color: #a4a7b0; }
    .crunch-info-panel a { color: #fff; text-decoration-thickness: 1px; text-underline-offset: 2px; }
    .crunch-info-panel a:hover { color: #f47521; }
    .crunch-info-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .crunch-info-chip {
      border: 1px solid rgba(244, 117, 33, 0.7);
      border-radius: 999px;
      padding: 2px 8px;
      color: #f2f2f2;
      font-size: 12px;
    }
    a.crunch-info-chip {
      color: #f2f2f2;
      text-decoration: none;
    }
    a.crunch-info-chip:hover,
    a.crunch-info-chip:focus-visible {
      color: #000;
      background: #f47521;
      border-color: #f47521;
    }
    .crunch-info-related { display: flex; flex-direction: column; gap: 8px; padding-bottom: 6px; }
    .crunch-info-related-item { display: flex; flex-direction: column; gap: 2px; }
    .crunch-info-links { display: flex; gap: 10px; font-size: 12px; }
    .crunch-info-foot { margin-top: 14px; color: #8d9099; font-size: 11px; }
    .crunch-info-stack { display: flex; flex-direction: column; gap: 2px; }
    html.crunch-info-lock, html.crunch-info-lock body { overflow: hidden; }
    @media (max-width: 640px) {
      .crunch-info-panel { width: 100vw; }
      .crunch-info-row { grid-template-columns: 96px 1fr; }
      .crunch-info-btn { height: 36px; padding: 0 12px; margin-right: 6px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .crunch-info-panel, .crunch-info-backdrop { transition: none; }
    }
  `;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function link(href, text) {
    const safe = Logic.safeHttpUrl(href);
    if (!safe) return el("span", null, text);
    const node = el("a", null, text);
    node.href = safe;
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    return node;
  }

  // Same-tab Crunchyroll page. External ratings keep the blank-target helper above.
  function siteLink(href, text, className) {
    const path = Logic.safeSitePath(href);
    if (!path) return el("span", className, text);
    const node = el("a", className, text);
    node.href = path;
    node.addEventListener("click", function () {
      document.documentElement.classList.remove("crunch-info-lock");
    });
    return node;
  }

  function ensureStyle() {
    if (document.getElementById("crunch-info-style")) return;
    const style = el("style");
    style.id = "crunch-info-style";
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureShell() {
    if (UI.panel) return;
    ensureStyle();
    UI.backdrop = el("div", "crunch-info-backdrop");
    UI.backdrop.hidden = true;
    UI.backdrop.addEventListener("click", closePanel);

    UI.panel = el("aside", "crunch-info-panel");
    UI.panel.id = "crunch-info-panel";
    UI.panel.hidden = true;
    UI.panel.setAttribute("role", "dialog");
    UI.panel.setAttribute("aria-modal", "true");
    UI.panel.setAttribute("aria-labelledby", "crunch-info-title");

    const head = el("div", "crunch-info-head");
    const titles = el("div");
    titles.appendChild(el("h2", null, "Series"));
    titles.lastChild.id = "crunch-info-title";
    titles.appendChild(el("div", "crunch-info-match"));
    titles.lastChild.id = "crunch-info-match";
    head.appendChild(titles);
    const actions = el("div", "crunch-info-head-actions");
    const refresh = el("button", "crunch-info-text", "Refresh");
    refresh.type = "button";
    refresh.addEventListener("click", function () { loadAll(true); });
    const close = el("button", "crunch-info-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", closePanel);
    actions.append(refresh, close);
    head.appendChild(actions);

    const body = el("div", "crunch-info-body");
    body.append(
      section("ci-lists", "Lists"),
      section("ci-ratings", "Ratings"),
      section("ci-status", "Status"),
      section("ci-details", "Details"),
      section("ci-related", "Related")
    );
    const foot = el("p", "crunch-info-foot", "Ratings from AniList and MyAnimeList. Lists stay on your Crunchyroll account.");
    body.appendChild(foot);
    UI.panel.append(head, body);
    document.body.append(UI.backdrop, UI.panel);
  }

  function section(id, title) {
    const details = el("details");
    details.open = true;
    details.appendChild(el("summary", null, title));
    const body = el("div");
    body.id = id;
    details.appendChild(body);
    return details;
  }

  function sectionBody(id) {
    return UI.panel && UI.panel.querySelector("#" + id);
  }

  function row(label, value) {
    const line = el("div", "crunch-info-row");
    line.appendChild(el("div", "crunch-info-label", label));
    const cell = el("div");
    if (typeof value === "string") cell.textContent = value;
    else if (value) cell.appendChild(value);
    else cell.textContent = "—";
    line.appendChild(cell);
    return line;
  }

  function setSection(id, nodes) {
    const body = sectionBody(id);
    if (!body) return;
    body.replaceChildren();
    nodes.forEach(function (node) { body.appendChild(node); });
  }

  function message(text) {
    return el("p", "crunch-info-muted", text);
  }

  function isOpen() {
    return Boolean(UI.panel && UI.panel.classList.contains("is-open"));
  }

  function openPanel() {
    if (!UI.route) return;
    ensureShell();
    UI.backdrop.hidden = false;
    UI.panel.hidden = false;
    UI.panel.getBoundingClientRect();
    UI.backdrop.classList.add("is-open");
    UI.panel.classList.add("is-open");
    UI.open = true;
    document.documentElement.classList.add("crunch-info-lock");
    if (UI.button) UI.button.setAttribute("aria-expanded", "true");
    const close = UI.panel.querySelector(".crunch-info-close");
    if (close) close.focus();
    startClock();
    if (!UI.panel.dataset.loaded) loadAll(false);
  }

  function closePanel() {
    if (!UI.panel) return;
    UI.panel.classList.remove("is-open");
    UI.backdrop.classList.remove("is-open");
    UI.open = false;
    document.documentElement.classList.remove("crunch-info-lock");
    if (UI.button) UI.button.setAttribute("aria-expanded", "false");
    stopClock();
    setTimeout(function () {
      if (!isOpen() && UI.panel) {
        UI.panel.hidden = true;
        UI.backdrop.hidden = true;
      }
    }, 260);
    if (UI.button) UI.button.focus();
  }

  function startClock() {
    stopClock();
    const tick = function () {
      UI.panel.querySelectorAll("[data-ci-countdown]").forEach(function (node) {
        const at = Number(node.getAttribute("data-ci-countdown"));
        node.textContent = Logic.formatCountdown(at, Date.now()) || "";
      });
    };
    tick();
    UI.clock = setInterval(tick, 1000);
  }

  function stopClock() {
    if (UI.clock) clearInterval(UI.clock);
    UI.clock = 0;
  }

  function scoreText(value, tenths) {
    if (typeof value !== "number" || !isFinite(value)) return null;
    if (tenths) return (value / 10).toFixed(1);
    return String(Math.round(value * 100) / 100);
  }

  function ratingValue(score, rank, context, href, unavailable) {
    const wrap = el("div", "crunch-info-stack");
    if (unavailable && !score) {
      const note = el("span", "crunch-info-muted", "Unavailable");
      if (unavailable) note.title = unavailable;
      wrap.appendChild(note);
      return wrap;
    }
    const text = (score || "—") + (rank ? " · #" + Math.round(rank) + (context ? " " + context : "") : "");
    wrap.appendChild(href ? link(href, text) : el("span", null, text));
    return wrap;
  }

  function paintHeader() {
    const title = UI.panel.querySelector("#crunch-info-title");
    const match = UI.panel.querySelector("#crunch-info-match");
    const pageTitle = collectTitles()[0] || (UI.route && UI.route.id) || "Series";
    title.textContent = pageTitle;
    match.replaceChildren();
    const view = UI.external;
    if (!view) return;
    if (view.weak) {
      const warn = el("div", "crunch-info-warn", "Possible match. Confirm this is the right series.");
      match.appendChild(warn);
    }
    const links = el("div", "crunch-info-links");
    if (view.anilistUrl) links.appendChild(link(view.anilistUrl, "AniList"));
    if (view.malUrl) links.appendChild(link(view.malUrl, "MyAnimeList"));
    if (links.childNodes.length) match.appendChild(links);
  }

  function paintLists(result) {
    if (!result || result.error && !result.data) {
      setSection("ci-lists", [message((result && result.error && result.error.message) || "Couldn't load your lists.")]);
      return;
    }
    const data = result.data || result;
    const stale = result.stale ? [message("Showing saved list data.")] : [];
    if (data.signedOut) {
      setSection("ci-lists", stale.concat([message("Sign in to Crunchyroll to see your Watchlist and Crunchylists.")]));
      return;
    }
    const watch = data.watchlist === true
      ? siteLink(Logic.watchlistPath(location.pathname), "On your Watchlist")
      : (data.watchlist === false ? "Not on your Watchlist" : (data.watchlistError || "—"));
    const memberships = Array.isArray(data.crunchylists) ? data.crunchylists : null;
    let crunch = "—";
    if (data.crunchylistError && !memberships) crunch = data.crunchylistError;
    else if (memberships && memberships.length) {
      const chips = el("div", "crunch-info-chips");
      memberships.forEach(function (list) {
        const title = (list && list.title) || "Untitled list";
        const href = Logic.crunchylistPath(list && list.id, location.pathname);
        chips.appendChild(href ? siteLink(href, title, "crunch-info-chip") : el("span", "crunch-info-chip", title));
      });
      setSection("ci-lists", stale.concat([row("Watchlist", watch), row("Crunchylists", chips)]));
      return;
    } else if (data.hasAnyCrunchylist === false) crunch = "You have no Crunchylists";
    else if (memberships) crunch = "Not on a Crunchylist";
    else if (data.crunchylistError) crunch = data.crunchylistError;
    setSection("ci-lists", stale.concat([row("Watchlist", watch), row("Crunchylists", crunch)]));
  }

  function paintExternal(result) {
    if (!result || (result.error && !result.data)) {
      const text = (result && result.error && result.error.message) || "Couldn't load ratings.";
      setSection("ci-ratings", [message(text)]);
      setSection("ci-status", [message(text)]);
      UI.external = null;
      paintHeader();
      paintRelated(null);
      paintDetails(null);
      return;
    }
    const view = result.data;
    UI.external = view;
    paintHeader();
    if (!view) {
      setSection("ci-ratings", [message("No AniList or MyAnimeList match for this series.")]);
      setSection("ci-status", [message("No status, because the series was not matched.")]);
      paintRelated(null);
      paintDetails(null);
      return;
    }
    const stale = result.stale ? [message("Showing saved ratings.")] : [];
    setSection("ci-ratings", stale.concat([
      row("AniList", ratingValue(scoreText(view.anilistScore, true), view.anilistRank, view.anilistRankContext, view.anilistUrl)),
      row("MyAnimeList", ratingValue(scoreText(view.malScore, false), view.malRank, null, view.malUrl, view.malError)),
    ]));
    const statusLines = [
      row("AniList", view.statusAnilist || "—"),
      row("MyAnimeList", view.statusMal || (view.malError && !view.latestSeasonTitle ? "Unavailable" : "—")),
    ];
    if (view.latestSeasonTitle) {
      statusLines.push(message("Entire series, from the latest season: " + view.latestSeasonTitle));
    }
    setSection("ci-status", statusLines);
    paintRelated(view);
    paintDetails(view);
    if (isOpen()) startClock();
  }

  function paintRelated(view) {
    const related = view && view.related;
    if (!related || !related.length) {
      setSection("ci-related", [message("No related anime.")]);
      return;
    }
    const list = el("div", "crunch-info-related");
    related.forEach(function (item) {
      const block = el("div", "crunch-info-related-item");
      block.appendChild(el("div", null, item.label + " — " + item.title));
      const links = el("div", "crunch-info-links");
      if (item.anilistUrl) links.appendChild(link(item.anilistUrl, "AniList"));
      if (item.malUrl) links.appendChild(link(item.malUrl, "MyAnimeList"));
      if (links.childNodes.length) block.appendChild(links);
      list.appendChild(block);
    });
    setSection("ci-related", [list]);
  }

  function nextEpisodeNode(view) {
    if (!view || !view.nextAiringAt) {
      if (view && view.statusAnilist === "Not yet aired") return "No date yet";
      return "None scheduled";
    }
    const stack = el("div", "crunch-info-stack");
    if (view.nextEpisode) stack.appendChild(el("div", null, "Episode " + view.nextEpisode));
    stack.appendChild(el("div", null, new Date(view.nextAiringAt).toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })));
    stack.appendChild(el("div", "crunch-info-muted")).setAttribute("data-ci-countdown", String(view.nextAiringAt));
    stack.lastChild.textContent = Logic.formatCountdown(view.nextAiringAt, Date.now()) || "";
    return stack;
  }

  function studioNode(view) {
    const studios = view && view.studios;
    if (!studios || !studios.length) return "—";
    const wrap = el("div");
    studios.forEach(function (studio, index) {
      if (index) wrap.appendChild(document.createTextNode(", "));
      wrap.appendChild(studio.url ? link(studio.url, studio.name) : el("span", null, studio.name));
    });
    return wrap;
  }

  function paintDetails(view) {
    const progress = UI.progress;
    const lines = [row("Next episode", nextEpisodeNode(view))];
    if (!progress) lines.push(row("Your progress", "Loading…"));
    else if (progress.error && progress.data == null && !progress.signedOut) lines.push(row("Your progress", progress.error.message || "Couldn't load progress."));
    else {
      const data = progress.data || progress;
      if (data.signedOut) {
        const stack = el("div", "crunch-info-stack");
        stack.appendChild(el("div", null, "Sign in to see what you've watched."));
        const total = data.total || (view && view.episodes);
        if (total) stack.appendChild(el("div", "crunch-info-muted", "Listed length: " + total + (total === 1 ? " episode" : " episodes")));
        lines.push(row("Your progress", stack));
      } else {
        const merged = {
          watched: data.watched,
          total: data.total || (view && view.episodes) || null,
          position: data.position,
        };
        const page = pageWatchedCount();
        if (page) {
          if (merged.watched == null || page.watched > merged.watched) merged.watched = page.watched;
          if (!merged.total) merged.total = page.total;
        }
        if (merged.total && merged.watched != null && merged.watched > merged.total) merged.total = merged.watched;
        if (!UI.progressPaintRetry && isOpen() && (merged.watched == null || merged.watched === 0)) {
          UI.progressPaintRetry = true;
          setTimeout(function () { if (isOpen()) paintDetails(UI.external); }, 1200);
        }
        lines.push(row("Your progress", Logic.formatProgress(merged) || data.error || "—"));
        if (data.position && data.watched != null) lines.push(row("Continue", data.position));
      }
    }
    lines.push(row("Studio", studioNode(view)));
    lines.push(row("Source", (view && view.source) || "—"));
    const stale = progress && progress.stale ? [message("Showing saved progress.")] : [];
    setSection("ci-details", stale.concat(lines));
  }

  function showLoading() {
    const loading = message("Loading…");
    setSection("ci-lists", [message("Loading…")]);
    setSection("ci-ratings", [message("Loading…")]);
    setSection("ci-status", [message("Loading…")]);
    setSection("ci-details", [row("Next episode", "Loading…"), row("Your progress", "Loading…"), row("Studio", "—"), row("Source", "—")]);
    setSection("ci-related", [loading]);
  }

  function forgetRouteCache(route) {
    const prefix = CONFIG.cachePrefix;
    storageDelete(prefix + "external:" + route.id);
    storageDelete(prefix + "external2:" + route.id);
    storageDelete(prefix + "external3:" + route.id);
    storageDelete(prefix + "external4:" + route.id);
    storageDelete(prefix + "external5:" + route.id);
    storageDelete(prefix + "seasons:" + route.id + ":" + pageLocale());
    if (session && session.accountId) {
      storageDelete(prefix + "lists:" + session.accountId + ":" + route.id);
      storageDelete(prefix + "lists2:" + session.accountId + ":" + route.id);
      storageDelete(prefix + "progress:" + session.accountId + ":" + route.id);
      storageDelete(prefix + "progress2:" + session.accountId + ":" + route.id);
      storageDelete(prefix + "progress3:" + session.accountId + ":" + route.id);
      storageDelete(prefix + "progress4:" + session.accountId + ":" + route.id);
      storageDelete(prefix + "progress5:" + session.accountId + ":" + route.id);
      storageDelete(prefix + "progress6:" + session.accountId + ":" + route.id);
    }
  }

  async function loadAll(force) {
    if (!UI.route) return;
    const route = UI.route;
    const gen = ++UI.loadGen;
    if (UI.abort) UI.abort.abort();
    UI.abort = new AbortController();
    const signal = UI.abort.signal;
    if (force) forgetRouteCache(route);
    UI.external = null;
    UI.progress = null;
    UI.progressPaintRetry = false;
    UI.panel.dataset.loaded = "1";
    showLoading();
    paintHeader();

    const titles = collectTitles();
    loadLists(route, force, signal).then(function (result) {
      if (gen !== UI.loadGen) return;
      paintLists(result);
    }).catch(function (error) {
      if (gen !== UI.loadGen || (error && error.name === "AbortError")) return;
      paintLists({ error: error });
    });

    loadExternal(route, titles, force, signal).then(async function (result) {
      if (gen !== UI.loadGen) return;
      const view = result && result.data;
      const uncertain = (view && view.weak) || (result && !result.error && !view);
      if (uncertain) {
        try {
          const user = await getSession();
          const cmsTitle = user.authorization ? await loadSeriesTitle(route.id, user.authorization, signal) : null;
          const again = uniqueTitles(titles.concat([cmsTitle]));
          if (cmsTitle && again.length > titles.length) {
            // Score against every title, but search the catalog title first.
            // Keep the first match when the catalog title does not score higher.
            const nextView = await searchExternal(route, [cmsTitle].concat(titles), signal);
            if (gen !== UI.loadGen) return;
            if (nextView && (!view || nextView.score >= view.score)) {
              storageSet(CONFIG.cachePrefix + "external5:" + route.id, {
                savedAt: Date.now(),
                ttl: Logic.externalTtl(nextView, CONFIG.ttl),
                data: nextView,
              });
              paintExternal({ data: nextView, stale: false });
              return;
            }
          }
        } catch (error) {
          log("cms title skipped", error && error.message);
        }
      }
      paintExternal(result);
    }).catch(function (error) {
      if (gen !== UI.loadGen || (error && error.name === "AbortError")) return;
      paintExternal({ error: error });
    });

    loadProgress(route, force, signal).then(function (result) {
      if (gen !== UI.loadGen) return;
      UI.progress = result;
      paintDetails(UI.external);
    }).catch(function (error) {
      if (gen !== UI.loadGen || (error && error.name === "AbortError")) return;
      UI.progress = { error: error };
      paintDetails(UI.external);
    });
  }

  // ---------------------------------------------------------------------------
  // Button placement. The series menu is the top-right More control. "More
  // details" only expands the synopsis, so it is never the anchor. React drops
  // nodes it does not own; the observer puts the button back.
  // ---------------------------------------------------------------------------

  function controlLabel(node) {
    const aria = node.getAttribute("aria-label") || node.getAttribute("title");
    if (aria && aria.trim()) return aria.trim();
    const copy = node.cloneNode(true);
    copy.querySelectorAll("svg, style, script").forEach(function (child) { child.remove(); });
    return (copy.textContent || "").replace(/\s+/g, " ").trim();
  }

  function isSeriesMoreControl(node) {
    if (!node || node === UI.button) return false;
    const tag = node.tagName;
    if (tag !== "BUTTON" && node.getAttribute("role") !== "button" && !node.hasAttribute("aria-haspopup")) return false;
    if (node.closest("nav, footer, [data-crunch-info='button']")) return false;
    return Logic.isSeriesMoreLabel(controlLabel(node), CONFIG.moreNames);
  }

  function findAnchor() {
    const episodeHeading = Array.from(document.querySelectorAll("h2, h3")).find(function (heading) {
      return /^\s*(episodes|seasons)\b/i.test(heading.textContent || "");
    });
    const episodeTop = episodeHeading ? episodeHeading.getBoundingClientRect().top : Infinity;
    const ranked = [];
    document.querySelectorAll("button, [role='button'], [aria-haspopup]").forEach(function (node) {
      if (!isSeriesMoreControl(node)) return;
      const rect = node.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8) return;
      // Episode rows have their own More menus, below the episodes heading.
      if (rect.top >= episodeTop - 8) return;
      ranked.push({ node: node, top: rect.top, right: rect.right });
    });
    ranked.sort(function (a, b) {
      if (Math.abs(a.top - b.top) > 48) return a.top - b.top;
      return b.right - a.right;
    });
    return ranked.length ? ranked[0].node : null;
  }

  function cssColor(value) {
    const match = String(value || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!match) return null;
    return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] == null ? 1 : Number(match[4]) };
  }

  function isOrange(value) {
    const color = cssColor(value);
    if (!color || color.a < 0.4) return false;
    return color.r > 180 && color.g > 40 && color.g < 190 && color.b < 120;
  }

  function controlName(node) {
    return (node.getAttribute("aria-label") || node.innerText || "").replace(/\s+/g, " ").trim();
  }

  // Copy the live Watch and Add to Watchlist colors so INFO stays in the site palette.
  function applySiteButtonColors(button) {
    const nodes = Array.from(document.querySelectorAll("button, a")).filter(function (node) {
      return node !== button && !node.closest("[data-crunch-info='button']");
    });
    let watch = null;
    let watchlist = null;
    nodes.forEach(function (node) {
      const name = controlName(node);
      if (!watchlist && /watchlist/i.test(name)) watchlist = node;
      if (!watch && /^(watch|start watching|continue watching|resume)\b/i.test(name)) watch = node;
    });
    if (!watch || !watchlist) {
      nodes.forEach(function (node) {
        const style = getComputedStyle(node);
        if (!watch && isOrange(style.backgroundColor)) watch = node;
        if (!watchlist && !isOrange(style.backgroundColor) && (isOrange(style.color) || isOrange(style.borderTopColor))) {
          watchlist = node;
        }
      });
    }
    if (watchlist && watchlist !== watch) {
      const style = getComputedStyle(watchlist);
      const ink = isOrange(style.color) ? style.color : (isOrange(style.borderTopColor) ? style.borderTopColor : "");
      const border = isOrange(style.borderTopColor) ? style.borderTopColor : ink;
      if (ink) button.style.setProperty("--ci-outline", ink);
      if (border) button.style.setProperty("--ci-outline-border", border);
      if (style.borderTopWidth && style.borderTopWidth !== "0px") button.style.borderWidth = style.borderTopWidth;
      if (style.borderRadius) button.style.borderRadius = style.borderRadius;
    }
    if (watch) {
      const style = getComputedStyle(watch);
      if (isOrange(style.backgroundColor)) {
        button.style.setProperty("--ci-fill", style.backgroundColor);
        button.style.setProperty("--ci-fill-text", style.color);
      }
    }
  }

  function ensureButton() {
    if (UI.button && UI.button.isConnected) return UI.button;
    const button = el("button", "crunch-info-btn", "INFO");
    button.type = "button";
    button.dataset.crunchInfo = "button";
    button.setAttribute("aria-label", "Series info");
    button.setAttribute("aria-controls", "crunch-info-panel");
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (isOpen()) closePanel();
      else openPanel();
    });
    UI.button = button;
    return button;
  }

  function sameRow(anchor, button) {
    const menu = anchor.getBoundingClientRect();
    const info = button.getBoundingClientRect();
    if (info.width < 8 || info.height < 8) return false;
    const menuMid = menu.top + menu.height / 2;
    const infoMid = info.top + info.height / 2;
    return Math.abs(menuMid - infoMid) <= 20;
  }

  function clearPin(button) {
    button.classList.remove("is-pinned");
    button.style.top = "";
    button.style.left = "";
    button.style.right = "";
    button.style.margin = "";
    delete button.dataset.crunchInfoPinned;
  }

  // Used when More is taken out of normal flow. Keeps INFO on its left edge.
  function pinBeside(anchor, button) {
    const rect = anchor.getBoundingClientRect();
    if (button.parentElement !== document.body) document.body.appendChild(button);
    button.classList.remove("is-floating");
    button.classList.add("is-pinned");
    button.dataset.crunchInfoPinned = "1";
    const height = rect.height >= 32 && rect.height <= 64 ? Math.round(rect.height) : (button.offsetHeight || 40);
    const width = button.offsetWidth || 72;
    button.style.height = height + "px";
    button.style.margin = "0";
    button.style.right = "auto";
    button.style.top = Math.max(8, rect.top + (rect.height - height) / 2) + "px";
    button.style.left = Math.max(8, rect.left - width - 8) + "px";
  }

  function placeButton(anchor) {
    const button = ensureButton();
    if (!anchor) {
      clearPin(button);
      if (document.body && button.parentElement !== document.body) document.body.appendChild(button);
      button.classList.add("is-floating");
      button.style.height = "";
      applySiteButtonColors(button);
      return;
    }
    anchor.dataset.crunchInfoAnchor = "1";
    applySiteButtonColors(button);
    if (button.dataset.crunchInfoPinned === "1") {
      pinBeside(anchor, button);
      return;
    }
    if (anchor.previousElementSibling !== button) anchor.insertAdjacentElement("beforebegin", button);
    button.classList.remove("is-floating");
    const height = anchor.getBoundingClientRect().height;
    button.style.height = height >= 32 && height <= 64 ? Math.round(height) + "px" : "";
    requestAnimationFrame(function () {
      const current = document.querySelector("[data-crunch-info-anchor]");
      if (current !== anchor || !button.isConnected) return;
      if (sameRow(anchor, button)) return;
      pinBeside(anchor, button);
    });
  }

  function removeButton() {
    if (UI.button && UI.button.parentElement) UI.button.remove();
  }

  function onKey(event) {
    if (!isOpen()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closePanel();
      return;
    }
    if (event.key !== "Tab" || !UI.panel) return;
    const items = UI.panel.querySelectorAll("button, a[href], summary");
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function enterRoute(route) {
    UI.route = route;
    UI.loadGen += 1;
    if (UI.abort) UI.abort.abort();
    if (UI.panel) delete UI.panel.dataset.loaded;
    UI.external = null;
    UI.progress = null;
    if (isOpen()) closePanel();
    clearTimeout(UI.fallbackTimer);
    UI.fallbackTimer = setTimeout(function () {
      if (!UI.route || UI.route.id !== route.id) return;
      if (UI.button && UI.button.isConnected && !UI.button.classList.contains("is-floating")) return;
      placeButton(null);
    }, CONFIG.fallbackButtonMs);
    log("series", route.id, route.slug);
  }

  function leaveRoute() {
    UI.route = null;
    UI.loadGen += 1;
    if (UI.abort) UI.abort.abort();
    clearTimeout(UI.fallbackTimer);
    removeButton();
    if (isOpen()) closePanel();
  }

  let syncScheduled = false;
  function scheduleSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    setTimeout(function () {
      syncScheduled = false;
      sync();
    }, 60);
  }

  function sync() {
    const route = Logic.parseSeriesPath(location.pathname);
    if (!route) {
      if (UI.route) leaveRoute();
      return;
    }
    if (!document.body) return;
    ensureShell();
    if (!UI.route || UI.route.id !== route.id) enterRoute(route);
    else UI.route.slug = route.slug;
    const anchor = findAnchor();
    if (anchor) {
      clearTimeout(UI.fallbackTimer);
      document.querySelectorAll("[data-crunch-info-anchor]").forEach(function (node) {
        if (node !== anchor) delete node.dataset.crunchInfoAnchor;
      });
      placeButton(anchor);
    }
  }

  function hookHistory() {
    function wrap(name) {
      const original = history[name];
      if (typeof original !== "function" || original.__crunchInfo) return;
      const wrapped = function () {
        const result = original.apply(this, arguments);
        queueMicrotask(sync);
        return result;
      };
      wrapped.__crunchInfo = true;
      history[name] = wrapped;
    }
    wrap("pushState");
    wrap("replaceState");
    window.addEventListener("popstate", sync);
  }

  function boot() {
    ensureShell();
    hookHistory();
    document.addEventListener("keydown", onKey);
    const observer = new MutationObserver(scheduleSync);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    function trackButton() {
      const anchor = document.querySelector("[data-crunch-info-anchor]");
      if (anchor && UI.button && UI.button.dataset.crunchInfoPinned === "1") pinBeside(anchor, UI.button);
    }
    window.addEventListener("resize", trackButton);
    window.addEventListener("scroll", trackButton, true);
    sync();
  }

  installNetworkHook();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
