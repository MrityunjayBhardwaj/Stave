/**
 * catalogueStability — a guard that the listed libraries (catalogue.ts) still serve
 * the same bytes to every requester (#2653).
 *
 * A declared library is pinned by the SHA-384 of its whole module graph (#2639). That
 * only holds if the URL serves identical bytes no matter who asks. esm.sh was measured
 * (2026-11-23) to serve different builds depending on the request's `Origin` header, and
 * — without `target=es2022` — a different build per browser (`Vary: User-Agent`). A
 * library that varied this way would be pinned correctly today and refused tomorrow, or
 * refused in one browser and not another, with nobody changing it: a published gallery
 * piece would silently stop playing.
 *
 * This checks each entry's graph hash across a matrix of requests that differ only in the
 * two headers esm.sh was seen to vary on — `Origin` (absent, and two different origins)
 * and `User-Agent` (the three engines) — and reports any entry whose hash isn't the same
 * under all of them.
 *
 * Why Node, not the three real browsers: a browser forbids a script from setting the
 * `Origin` header (it is set to the page's own origin), so the `Origin`-absent/-present
 * comparison the issue needs can't be made from page script. This runs the real loader
 * (`loadLibraryGraph`) in Node with the headers set explicitly, which exercises the same
 * two axes. `catalogueStability.live.test.ts` runs it over the real catalogue; the pure
 * {@link findInstability} is tested hermetically so the guard is known to redden.
 */

import { loadLibraryGraph, libraryGraphHash } from './graph'
import type { CatalogueEntry } from './catalogue'

/** One request shape: a label for messages, and the headers that make it differ. */
export interface RequestVariant {
  readonly label: string
  readonly headers: Readonly<Record<string, string>>
}

/** Fetch one module of `url`'s graph under a request variant. The default fetches over the
 *  network with the variant's headers; a test passes its own to vary bytes by variant. */
export type FetchForVariant = (moduleUrl: string, variant: RequestVariant) => Promise<string>

const networkFetchFor: FetchForVariant = async (moduleUrl, variant) => {
  const res = await fetch(moduleUrl, { headers: variant.headers })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${moduleUrl}`)
  return res.text()
}

/** `User-Agent` strings for the three engines the catalogue is checked in (the versions
 *  measured on 2026-11-23). Only the engine token matters to a CDN's `Vary: User-Agent`. */
export const ENGINE_USER_AGENTS: Readonly<Record<string, string>> = {
  chromium: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
  firefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:148.0) Gecko/20100101 Firefox/148.0',
  webkit: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Safari/605.1.15',
}

/** Two unrelated https origins; the measured difference was origin-present vs -absent and
 *  between origins, not the origin's value. */
export const PROBE_ORIGINS = ['https://a.stave-libcheck.test', 'https://b.stave-libcheck.test'] as const

/** The default matrix: {no Origin, origin A, origin B} × {the three engines' User-Agent}. */
export function defaultRequestMatrix(): RequestVariant[] {
  const out: RequestVariant[] = []
  const origins: Array<readonly [string, Record<string, string>]> = [
    ['no-origin', {}],
    ...PROBE_ORIGINS.map((o, i) => [`origin-${i === 0 ? 'A' : 'B'}`, { Origin: o }] as const),
  ]
  for (const [oLabel, oHeaders] of origins) {
    for (const [engine, ua] of Object.entries(ENGINE_USER_AGENTS)) {
      out.push({ label: `${oLabel}/${engine}`, headers: { ...oHeaders, 'User-Agent': ua } })
    }
  }
  return out
}

/** The graph hash of `url` as served under one request `variant`, through the real loader. */
export async function graphHashUnder(url: string, variant: RequestVariant, fetchFor: FetchForVariant = networkFetchFor): Promise<string> {
  const graph = await loadLibraryGraph(url, { fetchText: (moduleUrl) => fetchFor(moduleUrl, variant) })
  return libraryGraphHash(graph)
}

/** A label → hash map for one library, and whether all labels agreed. */
export interface EntryStability {
  readonly name: string
  readonly url: string
  readonly hashes: Readonly<Record<string, string>>
  readonly stable: boolean
  /** When unstable: the labels grouped by the hash each produced. */
  readonly groups?: Readonly<Record<string, string[]>>
}

/** Group the labels by the hash they produced; null when every hash is identical. A single
 *  distinct hash means the URL is byte-stable across the matrix; more than one means it
 *  serves different code to different requesters. Pure, so the guard can be shown to fail. */
export function findInstability(hashes: Readonly<Record<string, string>>): Record<string, string[]> | null {
  const groups: Record<string, string[]> = {}
  for (const [label, hash] of Object.entries(hashes)) (groups[hash] ??= []).push(label)
  return Object.keys(groups).length > 1 ? groups : null
}

/** One line per entry describing its stability, for a test's failure message or a log. */
export function describeStability(result: EntryStability): string {
  if (result.stable) return `${result.name}: stable (${Object.keys(result.hashes).length} requests, one hash)`
  const byHash = Object.entries(result.groups ?? {})
    .map(([hash, labels]) => `    ${hash.slice(0, 16)}…  ${labels.join(', ')}`)
    .join('\n')
  return `${result.name}: UNSTABLE — ${result.url}\n${byHash}`
}

/** Hash every entry across the matrix (default {@link defaultRequestMatrix}). Network: used
 *  by the opt-in live guard. Entries are checked in parallel; each variant in sequence. */
export async function checkCatalogueStability(
  entries: readonly CatalogueEntry[],
  opts: { matrix?: readonly RequestVariant[]; fetchFor?: FetchForVariant } = {},
): Promise<EntryStability[]> {
  const matrix = opts.matrix ?? defaultRequestMatrix()
  const fetchFor = opts.fetchFor ?? networkFetchFor
  return Promise.all(
    entries.map(async (entry): Promise<EntryStability> => {
      const hashes: Record<string, string> = {}
      for (const variant of matrix) hashes[variant.label] = await graphHashUnder(entry.url, variant, fetchFor)
      const groups = findInstability(hashes)
      return { name: entry.name, url: entry.url, hashes, stable: groups === null, ...(groups ? { groups } : {}) }
    }),
  )
}
