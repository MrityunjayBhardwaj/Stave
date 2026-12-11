/**
 * #2651 — binding the hot builtins as locals (compileThreeSketch) instead of letting the
 * `with (__env)` block resolve them on every access.
 *
 * This reproduces the exact wrapper the compiler builds — `with (__env) { return (async
 * () => { 'use strict'; … })() }` — and toggles only the one line the fix adds:
 * `const { Math } = globalThis`. It times the same Math.sin loop both ways, in each engine,
 * so the number is the real cost of that line there. __env is shaped like the real one (a
 * getter + plain keys) so its HasProperty cost is realistic.
 *
 * The three engines aren't Playwright projects here (only chromium + device variants are),
 * so — like the other library specs — it launches each engine itself. It needs no app, so
 * it runs against about:blank. Asserts the bound form is faster (the fix does something),
 * with a wide margin so it isn't flaky; the PR carries the measured numbers.
 */
import { test, expect } from '@playwright/test'
import { ENGINES, type EngineName } from './_threeLibs'

const N = 5_000_000

/** A page-side script that builds + times the Math.sin loop the way the compiler would. */
function benchSource(bind: boolean, iterations: number): string {
  const globalsDecl = bind ? 'const { Math } = globalThis;' : ''
  // i and s are user-style locals (resolved through `with` either way); only Math differs.
  return `(() => {
    const makeEnv = () => {
      const e = {}
      Object.defineProperty(e, 'innerWidth', { get: () => 800, enumerable: true })
      Object.assign(e, { innerHeight: 600, document: {}, window: {}, requestAnimationFrame: () => 0 })
      return e
    }
    const fn = new Function('__env', "with (__env) { return (() => { 'use strict'; ${globalsDecl} let s = 0; for (let i = 0; i < ${iterations}; i++) s += Math.sin(i); return s })() }")
    const env = makeEnv()
    fn(env) // warm up (let the JIT settle) — not timed
    const t0 = performance.now()
    const s = fn(env)
    const t1 = performance.now()
    return { ms: t1 - t0, checksum: s }
  })()`
}

for (const engine of Object.keys(ENGINES) as EngineName[]) {
  test(`Math.sin in a hot loop: binding the builtin beats with(__env) — ${engine} (#2651)`, async () => {
    test.setTimeout(120_000)
    const browser = await ENGINES[engine].launch()
    try {
      const page = await browser.newPage()
      await page.goto('about:blank')
      const before = (await page.evaluate(benchSource(false, N))) as { ms: number; checksum: number }
      const after = (await page.evaluate(benchSource(true, N))) as { ms: number; checksum: number }

      const ratio = before.ms / after.ms
      console.log(`[#2651] ${engine}: ${N} Math.sin — with(env) ${before.ms.toFixed(1)}ms → bound ${after.ms.toFixed(1)}ms (${ratio.toFixed(1)}x)`)

      expect(after.checksum, 'same computation both ways').toBe(before.checksum)
      // The binding helps; a wide margin keeps it off the flake line (measured ratios are far higher).
      expect(after.ms, 'bound is faster than through with(env)').toBeLessThan(before.ms)
    } finally {
      await browser.close()
    }
  })
}
