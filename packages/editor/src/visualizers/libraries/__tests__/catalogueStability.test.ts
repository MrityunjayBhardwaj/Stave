/**
 * #2653 — the listed libraries must serve the same bytes to every requester, or a pinned
 * project can be refused tomorrow, or in one browser and not another.
 *
 * Hermetic tests prove the guard can both pass and FAIL: a URL that serves different bytes
 * under different headers is reported unstable; one that serves the same bytes is stable.
 * The opt-in live test (STAVE_LIVE_LIBS=1) runs it over the real catalogue against the
 * network, so a CDN that starts varying is caught.
 */
import { describe, it, expect } from 'vitest'
import {
  checkCatalogueStability,
  defaultRequestMatrix,
  findInstability,
  describeStability,
  type FetchForVariant,
} from '../catalogueStability'
import { LIBRARY_CATALOGUE, type CatalogueEntry } from '../catalogue'

const ENTRY: CatalogueEntry = {
  name: 'demo',
  title: 'Demo',
  version: '1.0.0',
  description: 'test entry',
  license: 'MIT',
  url: 'https://cdn.test/demo.mjs',
  importLine: "import x from 'demo'",
}

describe('findInstability (pure)', () => {
  it('null when every request produced the same hash', () => {
    expect(findInstability({ a: 'H', b: 'H', c: 'H' })).toBeNull()
  })
  it('groups the labels by hash when they disagree', () => {
    expect(findInstability({ a: 'H1', b: 'H1', c: 'H2' })).toEqual({ H1: ['a', 'b'], H2: ['c'] })
  })
})

describe('checkCatalogueStability', () => {
  it('reports a byte-stable URL as stable (one hash across the whole matrix)', async () => {
    const same: FetchForVariant = async () => 'export const x = 1\n'
    const [r] = await checkCatalogueStability([ENTRY], { fetchFor: same })
    expect(r.stable).toBe(true)
    expect(new Set(Object.values(r.hashes)).size).toBe(1)
    expect(Object.keys(r.hashes)).toEqual(defaultRequestMatrix().map((v) => v.label))
    expect(describeStability(r)).toMatch(/stable/)
  })

  it('FAILS a URL that serves different bytes to different Origins', async () => {
    // The exact shape #2653 measured: the body depends on whether (and which) Origin is sent.
    const varyByOrigin: FetchForVariant = async (_url, variant) => `export const build = ${JSON.stringify(variant.headers.Origin ?? 'none')}\n`
    const [r] = await checkCatalogueStability([ENTRY], { fetchFor: varyByOrigin })
    expect(r.stable).toBe(false)
    expect(r.groups && Object.keys(r.groups).length).toBe(3) // no-origin, A, B
    expect(describeStability(r)).toMatch(/UNSTABLE/)
  })

  it('FAILS a URL that serves a different build per User-Agent (Vary: User-Agent)', async () => {
    const varyByUa: FetchForVariant = async (_url, variant) => {
      const ua = variant.headers['User-Agent'] ?? ''
      const engine = ua.includes('Firefox') ? 'ff' : ua.includes('Chrome') ? 'cr' : 'wk'
      return `export const build = ${JSON.stringify(engine)}\n`
    }
    const [r] = await checkCatalogueStability([ENTRY], { fetchFor: varyByUa })
    expect(r.stable).toBe(false)
    expect(r.groups && Object.keys(r.groups).length).toBe(3) // three engines
  })
})

// Opt-in: the real catalogue against the real network. Slow; needs the internet.
describe.skipIf(process.env.STAVE_LIVE_LIBS !== '1')('#2653 live catalogue stability', () => {
  it(
    'every listed library hashes the same with no Origin, two origins, and the three engines',
    async () => {
      const results = await checkCatalogueStability(LIBRARY_CATALOGUE)
      for (const r of results) console.log(`[#2653] ${describeStability(r)}`)
      const unstable = results.filter((r) => !r.stable)
      expect(unstable.map((r) => r.name), unstable.map(describeStability).join('\n')).toEqual([])
    },
    240_000,
  )
})
