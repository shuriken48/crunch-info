# Changelog

## 1.0.16

- Add author, support, homepage, download, and update headers so Violentmonkey can install and update the script from GitHub.

## 1.0.15

- Make the INFO button background semi-transparent so the series image shows through. The open state stays the solid Watch-button orange.

## 1.0.14

- Open the Watchlist when the series is on it, and open each Crunchylist the series belongs to. A list the series is not on stays plain text.

## 1.0.13

- Give the INFO button a solid black background. The open state stays the solid Watch-button orange.

## 1.0.12

- Leave numbered seasons of the same series out of Related. Side stories, spin-offs, and movies stay.
- Show the latest season in English. A part with no AniList English title is named from the series title, such as "Season 4 Part 5".

## 1.0.11

- Show English titles in Related. AniList’s preferred title was the Japanese one when no AniList language was set.

## 1.0.10

- Remove the database title under the series name. It repeated the show and could name an older season, such as Season 3 of a four-season series.

## 1.0.9

- Style the INFO button like Add to Watchlist: orange border and label. The open state uses the same solid orange as the Watch button.

## 1.0.8

- Count the episode ids linked on the series page, and a card whose badge, label, or full progress bar says watched. Fixes the last episode staying off a finished 13-episode season.

## 1.0.7

- Count a season or series that was marked watched in full, including the other audio version of that season. Episode playheads still fill in anything the season mark does not cover.

## 1.0.6

- Treat a season or series marked watched as every episode in it. Episode playheads are read on their own, so a bulk version lookup can no longer wipe the count to zero.

## 1.0.5

- Count an episode as watched when any audio version is marked watched, and when the series page shows a Watched badge. Fixes a finished series that stopped at 12/13.

## 1.0.4

- Count episodes marked watched on Crunchyroll. A finished series no longer shows an empty watched count when there is no up-next episode.

## 1.0.3

- Report AniList and MyAnimeList status from the latest season in the sequel chain. A finished earlier season no longer marks the whole series finished.

## 1.0.2

- Read the MyAnimeList score, rank, and status from the anime page when Jikan does not return a score.

## 1.0.1

- Place the INFO button beside the top-right More menu. Leave the More details control under the synopsis alone.

## 1.0.0

- Add a ViolentMonkey script that places an INFO button beside the More menu on Crunchyroll series pages.
- Show Watchlist and Crunchylist membership, AniList and MyAnimeList score, rank, and status, the next episode countdown, in-order watch progress, studio, source, and related anime.
- Match a series by Crunchyroll id, URL slug, or title.
- Cache AniList, Jikan, and Crunchyroll responses in userscript storage.
