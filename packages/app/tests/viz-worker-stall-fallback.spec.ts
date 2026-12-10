/**
 * #2646 — a worker viz whose thread blocks before its first frame (Spark's nested worker
 * waiting on Atomics.wait in Firefox) sends `alive`/`loaded` and then never draws, with no
 * error. The liveness probe (ping/pong) catches it: a blocked thread stops answering, so
 * Stave falls back to the main thread with a Console note instead of leaving a blank pane.
 *
 * This reproduces the mechanism in any engine: the sketch renders red on the main thread,
 * but spins forever in its loop callback WHEN RUN IN THE WORKER — exactly a thread that
 * took the mount and then stopped turning its event loop. So the probe must trip and the
 * main-thread fallback must draw. Chromium is enough to prove the detection + fallback;
 * the real Firefox stall is intermittent, and this makes it deterministic.
 */
import { test, expect } from '@playwright/test'
import { openShared, playPattern, COUNT_RED, libResults, type ProjectFile } from './_threeLibs'

const SONG: ProjectFile = { id: 'song', path: 'song.strudel', language: 'strudel', content: `drums: s("bd*2").viz("probe")\n` }

// Renders a red frame on the main thread; blocks the thread forever in the worker. The
// block is in the loop callback, so the top level finishes (`loaded`) first — the shape of
// the #2646 stall. preserveDrawingBuffer so the red survives for readback.
const BLOCK_IN_WORKER: ProjectFile = {
  id: 'viz',
  path: 'probe.three',
  language: 'three',
  content: `import * as THREE from 'three'
${COUNT_RED}
const inWorker = typeof WorkerGlobalScope !== 'undefined'
const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true })
renderer.setClearColor(new THREE.Color(1, 0, 0), 1)
const scene = new THREE.Scene(); const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100)
let frames = 0
renderer.setAnimationLoop(() => {
  if (inWorker) { for (;;) {} } // block the worker thread forever — never answers a ping
  renderer.render(scene, camera)
  if (++frames === 5) report({ ...countRed(renderer) })
})
`,
}

// The control: a normal worker sketch (renders in both realms) must NOT fall back — the
// probe must distinguish a blocked thread from a working one, or it would move every sketch.
const HEALTHY: ProjectFile = {
  id: 'viz',
  path: 'probe.three',
  language: 'three',
  content: `import * as THREE from 'three'
${COUNT_RED}
const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true })
renderer.setClearColor(new THREE.Color(1, 0, 0), 1)
const scene = new THREE.Scene(); const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100)
let frames = 0
renderer.setAnimationLoop(() => {
  renderer.render(scene, camera)
  if (++frames === 5) report({ ...countRed(renderer) })
})
`,
}

test('a healthy worker viz keeps running on the worker — the probe does not move it (#2646)', async ({ page }) => {
  test.setTimeout(120_000)
  const warnings: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'warning' || m.type() === 'error') warnings.push(m.text())
  })
  await openShared(page, 'worker', 'stall-control', [SONG, HEALTHY])
  const r = await playPattern<{ red: number; realm: string }>(page, 'song.strudel', 60_000)
  // Give the probe window (5 s) time to wrongly fire, if it were going to.
  await page.waitForTimeout(6000)
  console.log(`[#2646] control results=${JSON.stringify(r.results)} vizWarnings=${JSON.stringify(warnings.filter((w) => w.includes('[viz]')))}`)
  expect(warnings.some((w) => /falling back/.test(w)), 'no fallback for a healthy worker sketch').toBe(false)
  expect(r.results[0]?.realm, 'stayed on the worker').toBe('worker')
  expect(r.results[0]?.red, 'drew red on the worker').toBeGreaterThan(0)
})

test('a worker viz whose thread blocks before a frame falls back to the main thread (#2646)', async ({ page }) => {
  test.setTimeout(120_000)
  const warnings: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'warning' || m.type() === 'error') warnings.push(m.text())
  })

  await openShared(page, 'worker', 'stall-fallback', [SONG, BLOCK_IN_WORKER])
  const r = await playPattern<{ red: number; of: number; realm: string }>(page, 'song.strudel', 90_000)

  console.log(`[#2646] results=${JSON.stringify(r.results)} warnings=${JSON.stringify(warnings.filter((w) => w.includes('[viz]')))}`)
  // It fell back to the main thread, saying so.
  expect(warnings.some((w) => /\[viz\].*falling back to the main thread/.test(w)), 'a Console note about the fallback').toBe(true)
  // And the main thread drew the sketch — a blank pane is exactly what this prevents.
  const results = (await libResults(page)) as Array<{ red: number; realm: string }>
  expect(results.length, 'the sketch reported a frame after falling back').toBeGreaterThan(0)
  expect(results[0].realm, 'the frame came from the main thread').toBe('main')
  expect(results[0].red, 'the main-thread fallback drew red').toBeGreaterThan(0)
})
