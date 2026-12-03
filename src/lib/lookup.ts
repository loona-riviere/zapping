// Retrouver une œuvre au catalogue à partir d'un titre d'export ou d'une
// recherche. Isolé ici parce que les imports et l'écran Chercher en ont besoin.
//
// Le problème commun : Netflix et l'utilisatrice nomment les séries en
// français, TVmaze n'indexe que le titre d'origine et ne connaît qu'une partie
// des alias. TMDB, lui, est localisé : il sert de dictionnaire.

import { originalTitlesFor, searchMovies, tmdbConfigured, type Movie } from './tmdb'
import { getShowWithEpisodes, searchShows, type ShowWithEpisodes, type TvShow } from './tvmaze'

export type FoundShow = ShowWithEpisodes & {
  /** Titre par lequel la série a été retrouvée, s'il diffère du titre demandé. */
  via?: string
}

/** `tried` liste les titres originaux proposés par TMDB, pour expliquer un échec. */
export type ShowLookup = { show: FoundShow | null; tried: string[] }

export type WideSearch = { results: TvShow[]; via?: string; tried: string[] }

/**
 * Recherche de séries élargie : TVmaze sur le titre tel quel, puis, s'il ne
 * connaît pas, sur les titres originaux que TMDB associe à ce titre français.
 */
export async function searchShowsWide(query: string): Promise<WideSearch> {
  const direct = await searchShows(query)
  if (!tmdbConfigured) return { results: direct, tried: [] }

  // TVmaze renvoie souvent du flou (« Mascarade » → « Máscara », « Mascarado »…)
  // sans jamais la série cherchée. Tant qu'aucun résultat ne porte un nom
  // proche de la requête, on consulte aussi TMDB et on met ses trouvailles
  // en tête, le flou TVmaze restant dessous.
  const wanted = normalizeTitle(query)
  const hasClose = direct.some((s) => {
    const n = normalizeTitle(s.name)
    return n.includes(wanted) || wanted.includes(n)
  })
  if (hasClose) return { results: direct, tried: [] }

  const tried = await originalTitlesFor(query)
  for (const candidate of tried.slice(0, 3)) {
    const hits = await searchShows(candidate)
    if (hits.length) {
      const ids = new Set(hits.map((h) => h.id))
      return { results: [...hits, ...direct.filter((d) => !ids.has(d.id))], via: candidate, tried }
    }
  }
  return { results: direct, tried }
}

type Candidate = { data: ShowWithEpisodes; enough: boolean }

const normalizeTitle = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/**
 * Le premier résultat TVmaze n'est pas toujours le bon : « Good Doctor » renvoie
 * la série coréenne (20 épisodes) alors que l'export en compte 65, donc c'est la
 * version américaine qui était regardée. Quand on sait combien d'épisodes ont été
 * vus, on descend dans les résultats jusqu'à en trouver un d'au moins cette
 * taille ; sinon on garde le premier.
 *
 * Si aucun ne l'atteint, le premier sondé n'est pas forcément le meilleur
 * repli : « Arcane » a un jour cédé la place à « Earth Arcade » simplement
 * parce que TVmaze le classait avant dans ses résultats. Parmi les candidats
 * trop courts, on préfère donc celui dont le nom correspond exactement au
 * titre cherché, plutôt que le premier sondé.
 */
async function firstFitting(results: TvShow[], minEpisodes: number, title: string): Promise<Candidate | null> {
  if (!results.length) return null
  // Chaque candidat coûte une requête : on n'en sonde plusieurs que si le
  // premier est manifestement trop court.
  const probe = minEpisodes > 0 ? results.slice(0, 3) : results.slice(0, 1)
  const wanted = normalizeTitle(title)
  let fallback: ShowWithEpisodes | null = null
  let fallbackIsExact = false
  for (const r of probe) {
    const data = await getShowWithEpisodes(r.id)
    if (data.episodes.length >= minEpisodes) return { data, enough: true }
    const exact = normalizeTitle(data.show.name) === wanted
    if (!fallback || (exact && !fallbackIsExact)) {
      fallback = data
      fallbackIsExact = exact
    }
  }
  return fallback ? { data: fallback, enough: false } : null
}

export async function findShow(
  title: string,
  opts: { minEpisodes?: number } = {},
): Promise<ShowLookup> {
  const min = opts.minEpisodes ?? 0

  const direct = await firstFitting(await searchShows(title), min, title)
  if (direct?.enough) return { show: direct.data, tried: [] }
  if (!tmdbConfigured) return { show: direct?.data ?? null, tried: [] }

  const tried = await originalTitlesFor(title)
  for (const candidate of tried.slice(0, 3)) {
    const hit = await firstFitting(await searchShows(candidate), min, candidate)
    // On n'accepte un candidat TMDB que s'il atteint le plancher d'épisodes.
    // TMDB traduit en flou : « Arcane » a un jour renvoyé « Earth Arcade »
    // dans ses résultats, sans aucun rapport. Sans ce plancher, un titre sans
    // correspondance directe sur TVmaze pouvait atterrir sur n'importe quelle
    // série que TMDB associait vaguement à la requête — en silence, ce qui
    // est pire que de ne rien trouver.
    if (hit?.enough) return { show: { ...hit.data, via: candidate }, tried }
  }
  // Rien n'atteint le plancher : on garde le meilleur résultat direct s'il y
  // en a un (série réellement trouvée, juste avec moins d'épisodes que de
  // lignes Netflix — reprises, previews...), plutôt qu'une estimation TMDB
  // non vérifiée.
  return { show: direct?.data ?? null, tried }
}

export type FoundMovie = { movie: Movie; via?: string }

/**
 * Netflix accole souvent un sous-titre au titre du film (« Love Again : un peu,
 * beaucoup, passionnément »), que TMDB n'indexe pas tel quel. Quand la recherche
 * complète ne donne rien, on réessaie sur la partie avant le deux-points.
 *
 * C'est un raccourci qui peut se tromper — « Bureau des cœurs: Amour fruité »
 * est un épisode de série, pas un film — d'où le `via` renvoyé, que l'écran de
 * relecture affiche pour rendre le rapprochement visible.
 */
export async function findMovie(title: string): Promise<FoundMovie | null> {
  if (!tmdbConfigured) return null

  const direct = await searchMovies(title)
  if (direct.length) return { movie: direct[0] }

  const head = title.split(/\s*:\s*/)[0].trim()
  if (!head || head === title) return null
  const hits = await searchMovies(head)
  return hits.length ? { movie: hits[0], via: head } : null
}

/** Phrase d'échec qui dit ce qui a été tenté, pour que l'utilisatrice puisse juger. */
export function explainMiss(tried: string[], kind: 'show' | 'movie'): string {
  const where = kind === 'movie' ? 'parmi les films' : 'au catalogue des séries'
  if (!tmdbConfigured) {
    return `Introuvable ${where} — essaie le titre original.`
  }
  if (!tried.length) {
    const nothing = kind === 'movie' ? 'aucun film' : 'aucune série'
    return `Introuvable ${where}, et TMDB ne connaît ${nothing} sous ce titre. Vérifie l'orthographe, ou cherche l'œuvre sur themoviedb.org pour trouver son titre d'origine.`
  }
  const list = tried.slice(0, 3).map((t) => `« ${t} »`).join(', ')
  return `Introuvable ${where}. TMDB propose ${list}, que TVmaze ne connaît pas non plus.`
}
