/**
 * _2663-soundfont-end-to-end — the capstone observation for the custom-soundfont
 * arc (#2658–#2662). Underscore-prefixed, run directly (not a gate spec), like
 * its siblings.
 *
 * It proves, by LISTENING to the rendered audio rather than trusting exit codes:
 *
 *  1. A font plays IN TUNE across the keyboard — the playback-rate maths Stave is
 *     responsible for tracks equal temperament, so intervals are correct and the
 *     per-note tuning is consistent (no per-note octave/semitone glitch).
 *  2. The whole path survives a reload in the RUNNING app: an .sf2 uploaded
 *     through the real Library gesture is re-registered by the engine's boot step
 *     (#2661) and still plays.
 *  3. A project that references a font this machine does not have degrades
 *     gracefully — a clear "not found" signal, the sound skipped, no hard crash.
 *
 * ─── A note on this fixture's pitch (observed, grounded) ──────────────────────
 * `vintage-dreams.sf2` sounds ONE OCTAVE (+~18 cents) above the written note.
 * That is the FONT's own voicing, faithfully reproduced — not a Stave bug:
 *   • a pure `sine` at MIDI 69 renders at exactly 440.0 Hz (the pipeline is
 *     octave-correct), and a built-in GM font renders at the right octave;
 *   • sfumato builds the buffer at the sample's native rate and uses the standard
 *     SF2 tuning formula;
 *   • the font's own sample headers name samples `*-0440` (a 440 Hz tone) yet root
 *     them at key 60, so the sample content sits an octave above its declared root.
 * So this spec asserts Stave's responsibility — CONSISTENT, correct RELATIVE
 * tuning across the keyboard — not an absolute A4 = 440, which is the font's call.
 */
import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { bootApp } from './_appBoot'

const FIXTURE = join(__dirname, 'fixtures', 'vintage-dreams.sf2')

type Probe = {
  renderNotes(
    sf2Base64: string,
    name: string,
    midis: number[],
  ): Promise<{
    ok: boolean
    key?: string
    renders?: { midi: number; wav: string; played: number }[]
    error?: string
  }>
  run(
    sf2Base64: string,
    name?: string,
    code?: string,
  ): Promise<{ ok: boolean; played?: number; haps?: number; skipped?: { reason: string; count: number }[]; error?: string }>
  bootRegistersFromStore(name: string): Promise<{ present: boolean; played: number; error?: string }>
  storeReset(): Promise<void>
}
type W = {
  __staveSoundfontProbe?: Probe
  soundMap?: { get?: () => Record<string, { data?: { type?: string } }> }
}

/** Wait until the engine has warmed up and published its soundMap (GM set present). */
async function waitEngine(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const sm = (window as unknown as W).soundMap?.get?.()
      return Boolean(sm && Object.keys(sm).some((k) => k.startsWith('gm_')))
    },
    { timeout: 30000 },
  )
}

const hasKey = (page: Page, key: string) =>
  page.evaluate((k) => Boolean((window as unknown as W).soundMap?.get?.()?.[k]), key)

/** The Library is a toggled sidebar panel — open it if it isn't already. */
async function openLibrary(page: Page): Promise<void> {
  if (await page.locator('[data-asset-library]').count()) return
  await page.getByRole('button', { name: /library/i }).first().click()
  await page.locator('[data-asset-library]').waitFor({ timeout: 15000 })
}

async function waitProbe(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as unknown as W).__staveSoundfontProbe), {
    timeout: 20000,
  })
}

// ─── Pitch detection (runs in the test, over the rendered WAV) ────────────────

/** Decode a 16-bit PCM WAV (what `WavEncoder` emits) to mono Float32 + rate. */
function decodeWav(wav: Buffer): { sampleRate: number; samples: Float32Array } {
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  if (dv.getUint32(0, false) !== 0x52494646) throw new Error('not a RIFF/WAV')
  let off = 12
  let fmt: { channels: number; sampleRate: number; bits: number; audioFormat: number } | null = null
  let dataOff = -1
  let dataLen = 0
  while (off + 8 <= dv.byteLength) {
    const id = dv.getUint32(off, false)
    const sz = dv.getUint32(off + 4, true)
    if (id === 0x666d7420 /* 'fmt ' */) {
      fmt = {
        audioFormat: dv.getUint16(off + 8, true),
        channels: dv.getUint16(off + 10, true),
        sampleRate: dv.getUint32(off + 12, true),
        bits: dv.getUint16(off + 22, true),
      }
    } else if (id === 0x64617461 /* 'data' */) {
      dataOff = off + 8
      dataLen = sz
    }
    off += 8 + sz + (sz & 1)
  }
  if (!fmt || dataOff < 0) throw new Error('WAV missing fmt/data')
  if (fmt.audioFormat !== 1 || fmt.bits !== 16) throw new Error(`unexpected WAV fmt ${JSON.stringify(fmt)}`)
  const frames = Math.floor(dataLen / (2 * fmt.channels))
  const mono = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let s = 0
    for (let c = 0; c < fmt.channels; c++) s += dv.getInt16(dataOff + (i * fmt.channels + c) * 2, true) / 32768
    mono[i] = s / fmt.channels
  }
  return { sampleRate: fmt.sampleRate, samples: mono }
}

/**
 * YIN fundamental-frequency estimator (de Cheveigné & Kawahara 2002). The
 * cumulative-mean-normalised difference function with an absolute threshold
 * picks the SMALLEST period that dips below the threshold — the true
 * fundamental — so (unlike a raw-autocorrelation peak) it does not lock onto the
 * 2nd harmonic. Returns Hz, the RMS of the window, and a 0..1 periodicity clarity.
 */
function detectF0(
  x: Float32Array,
  sr: number,
  fmin = 50,
  fmax = 1600,
  threshold = 0.15,
): { hz: number; rms: number; clarity: number } {
  const n = x.length
  const s = x.subarray(Math.floor(n * 0.25), Math.floor(n * 0.7)) // skip the attack, track the sustain
  const N = s.length
  let rms = 0
  for (let i = 0; i < N; i++) rms += s[i] * s[i]
  rms = Math.sqrt(rms / N)
  if (rms < 1e-4) return { hz: -1, rms, clarity: 0 }

  const maxLag = Math.min(Math.floor(sr / fmin), Math.floor(N / 2))
  const minLag = Math.max(2, Math.floor(sr / fmax))
  const d = new Float32Array(maxLag + 1)
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0
    for (let i = 0; i < N - maxLag; i++) {
      const diff = s[i] - s[i + tau]
      sum += diff * diff
    }
    d[tau] = sum
  }
  const dp = new Float32Array(maxLag + 1)
  dp[0] = 1
  let run = 0
  for (let tau = 1; tau <= maxLag; tau++) {
    run += d[tau]
    dp[tau] = (d[tau] * tau) / run
  }
  let tau = -1
  for (let t = minLag; t < maxLag; t++) {
    if (dp[t] < threshold) {
      while (t + 1 <= maxLag && dp[t + 1] < dp[t]) t++
      tau = t
      break
    }
  }
  if (tau === -1) {
    let best = Infinity
    for (let t = minLag; t <= maxLag; t++) if (dp[t] < best) { best = dp[t]; tau = t }
  }
  if (tau < 1) return { hz: -1, rms, clarity: 0 }
  let T = tau
  if (tau > minLag && tau < maxLag) {
    const x1 = dp[tau - 1], x2 = dp[tau], x3 = dp[tau + 1]
    const a = (x1 + x3 - 2 * x2) / 2, b = (x3 - x1) / 2
    if (a !== 0) T = tau - b / (2 * a)
  }
  return { hz: sr / T, rms, clarity: 1 - dp[tau] }
}

const midiToHz = (m: number) => 440 * 2 ** ((m - 69) / 12)
const cents = (a: number, b: number) => 1200 * Math.log2(a / b)

// ─────────────────────────────────────────────────────────────────────────────

test('the font plays in tune across the keyboard — correct, consistent relative pitch (#2663)', async ({
  page,
}) => {
  test.setTimeout(120000)
  const sf2b64 = readFileSync(FIXTURE).toString('base64')
  const midis = [48, 55, 60, 64, 67, 69, 72] // C3 G3 C4 E4 G4 A4 C5

  await bootApp(page, { e2eHooks: true })
  await waitProbe(page)

  const res = await page.evaluate(
    async ({ sf2b64, midis }) =>
      (window as unknown as W).__staveSoundfontProbe!.renderNotes(sf2b64, 'vintage', midis),
    { sf2b64, midis },
  )
  expect(res.ok, res.error).toBe(true)
  expect(res.renders).toHaveLength(midis.length)

  // Detect each note's fundamental from its rendered audio.
  const measured = res.renders!.map((r) => {
    const { sampleRate, samples } = decodeWav(Buffer.from(r.wav, 'base64'))
    const { hz, rms, clarity } = detectF0(samples, sampleRate)
    return { midi: r.midi, played: r.played, hz, rms, clarity, offset: cents(hz, midiToHz(r.midi)) }
  })
  for (const m of measured) {
    // eslint-disable-next-line no-console
    console.log(
      `note ${m.midi}: ${m.hz.toFixed(1)}Hz  offset ${m.offset.toFixed(0)}c  clarity ${m.clarity.toFixed(3)}  played ${m.played}`,
    )
  }

  // Every note is audible and clearly pitched (a real sampled timbre, not silence
  // or noise) — the "timbre" half of the observation.
  for (const m of measured) {
    expect(m.played, `note ${m.midi} played`).toBeGreaterThan(0)
    expect(m.hz, `note ${m.midi} has a detectable pitch`).toBeGreaterThan(0)
    expect(m.clarity, `note ${m.midi} is strongly periodic`).toBeGreaterThan(0.8)
  }

  // CORRECT RELATIVE TUNING: every note shares the SAME offset from equal
  // temperament (this font's is ~+1 octave — its own voicing, see the file
  // header). A tight spread proves the playback-rate maths tracks the keyboard
  // note-for-note: no per-note octave/semitone glitch, intervals intact.
  const offsets = measured.map((m) => m.offset)
  const spread = Math.max(...offsets) - Math.min(...offsets)
  const mean = offsets.reduce((a, b) => a + b, 0) / offsets.length
  // eslint-disable-next-line no-console
  console.log(`mean offset ${mean.toFixed(1)}c, spread ${spread.toFixed(1)}c`)
  expect(spread, 'per-note tuning is consistent across the keyboard').toBeLessThan(25)

  // And the INTERVALS are right: the written octave C3→C4 is an octave in the
  // output, the fifth C3→G3 a fifth — proof the ratios, not just the spread, hold.
  const hzOf = (midi: number) => measured.find((m) => m.midi === midi)!.hz
  expect(Math.abs(cents(hzOf(60), hzOf(48)) - 1200), 'C3→C4 is an octave').toBeLessThan(20)
  expect(Math.abs(cents(hzOf(55), hzOf(48)) - 700), 'C3→G3 is a fifth').toBeLessThan(20)
})

test('uploaded through the UI, the font survives a reload and still plays (#2661/#2663)', async ({
  page,
}) => {
  test.setTimeout(120000)
  const bytes = readFileSync(FIXTURE)

  await bootApp(page, { e2eHooks: true })
  await openLibrary(page)
  await waitProbe(page)
  await waitEngine(page)

  // Clean slate: clear persisted fonts, reload so this boot re-registers from an
  // EMPTY store — the font must be absent before we upload it.
  await page.evaluate(() => (window as unknown as W).__staveSoundfontProbe!.storeReset())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openLibrary(page)
  await waitEngine(page)
  expect(await hasKey(page, 'sf_vintage'), 'absent before upload').toBe(false)

  // The real gesture: drop the bytes into the Library's upload input.
  await page
    .locator('[data-add-audio-input]')
    .setInputFiles({ name: 'vintage.sf2', mimeType: 'application/octet-stream', buffer: bytes })
  await expect(page.locator('[data-add-audio]')).toBeEnabled({ timeout: 20000 })
  await page.waitForFunction(() => Boolean((window as unknown as W).soundMap?.get?.()?.sf_vintage), {
    timeout: 20000,
  })
  expect(await hasKey(page, 'sf_vintage'), 'live after upload').toBe(true)

  // THE RELOAD. #2661's boot step must re-register the persisted font into the
  // RUNNING app's engine — not a probe's.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openLibrary(page)
  await waitEngine(page)
  await page.waitForFunction(() => Boolean((window as unknown as W).soundMap?.get?.()?.sf_vintage), {
    timeout: 30000,
  })
  const type = await page.evaluate(
    () => (window as unknown as W).soundMap?.get?.()?.sf_vintage?.data?.type ?? null,
  )
  expect({ present: await hasKey(page, 'sf_vintage'), type }).toEqual({ present: true, type: 'soundfont' })

  // …and it still renders audio from the store alone (store survived the reload).
  const boot = await page.evaluate(() =>
    (window as unknown as W).__staveSoundfontProbe!.bootRegistersFromStore('vintage'),
  )
  expect({ present: boot.present, plays: boot.played > 0 }, boot.error).toEqual({ present: true, plays: true })
})

test('a project that references a missing font degrades gracefully — no crash (#2663)', async ({
  page,
}) => {
  test.setTimeout(90000)
  const sf2b64 = readFileSync(FIXTURE).toString('base64')

  await bootApp(page, { e2eHooks: true })
  await waitProbe(page)

  // A pattern that mixes a present font with one this machine never registered —
  // the shape of opening someone else's project that used `sf_ghost`.
  const mixed = await page.evaluate(
    async (sf2b64) =>
      (window as unknown as W).__staveSoundfontProbe!.run(
        sf2b64,
        'vintage',
        'stack(note("60").s("sf_vintage"), note("62").s("sf_ghost_abc"))',
      ),
    sf2b64,
  )
  // No throw; the present sound plays, the missing one is SKIPPED with a clear
  // reason — a signal, not a silent swallow and not a crash.
  expect(mixed.ok, mixed.error).toBe(true)
  expect(mixed.played ?? 0, 'the present font still plays').toBeGreaterThan(0)
  expect(mixed.skipped ?? [], 'the missing font is reported, not swallowed').toEqual([
    { reason: expect.stringContaining('sf_ghost_abc'), count: 1 },
  ])

  // The engine is not wedged by the miss: a following valid render still plays.
  const after = await page.evaluate(
    async (sf2b64) =>
      (window as unknown as W).__staveSoundfontProbe!.run(sf2b64, 'vintage', 'note("60").s("sf_vintage")'),
    sf2b64,
  )
  expect({ ok: after.ok, plays: (after.played ?? 0) > 0 }).toEqual({ ok: true, plays: true })
})
