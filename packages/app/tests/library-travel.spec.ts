/**
 * #2655 part 1 — saving stave.libs.json does not remake a sketch that is already playing
 * (making it live is deferred). So the save shows a hint to Stop and Play, rather than the
 * change being silently ignored. The hint fires only while something is playing and a
 * sketch is present; a save when nothing plays is silent.
 *
 * The save path is the real one (handleSaveFile); the spec fires it through the E2E hook
 * `__staveSaveFileById` (which is exactly what Cmd+S on the file's tab calls) so it needn't
 * type into Monaco. Chromium is enough — the hint is plain app logic, not engine-specific.
 */
import { test, expect } from '@playwright/test'
import { openShared, playPattern, type ProjectFile } from './_threeLibs'

const SONG: ProjectFile = { id: 'song', path: 'song.strudel', language: 'strudel', content: `drums: s("bd*2").viz("probe")\n` }
const LIBS: ProjectFile = {
  id: 'libs',
  path: 'stave.libs.json',
  language: 'json',
  content: `{\n  "@sparkjsdev/spark": {\n    "url": "https://esm.sh/@sparkjsdev/spark@2.4.0?external=three&target=es2022",\n    "sha384": "${'A'.repeat(64)}"\n  }\n}\n`,
}
// A sketch file need only exist for the hint to apply; it draws nothing special here.
const SKETCH: ProjectFile = {
  id: 'viz',
  path: 'probe.three',
  language: 'three',
  content: `import * as THREE from 'three'\nconst r = new THREE.WebGLRenderer()\nconst s = new THREE.Scene(); const c = new THREE.PerspectiveCamera()\nr.setAnimationLoop(() => r.render(s, c))\n`,
}

const HINT = /Press Stop and Play to use the new libraries/

const save = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const id = (window as unknown as { __staveFileIdByPath: (p: string) => string | null }).__staveFileIdByPath('stave.libs.json')
    return id ? (window as unknown as { __staveSaveFileById: (i: string) => boolean }).__staveSaveFileById(id) : false
  })

test('saving stave.libs.json while a sketch plays hints to Stop and Play (#2655)', async ({ page }) => {
  test.setTimeout(120_000)
  await openShared(page, 'main', 'libs-hint', [SONG, SKETCH, LIBS])

  // Nothing playing yet: a save is silent (the control — the hint must be reachable AND avoidable).
  expect(await save(page)).toBe(true)
  await expect(page.locator('[data-testid="toast"]', { hasText: HINT })).toHaveCount(0)

  // Now play, then save: the hint shows.
  await playPattern(page, 'song.strudel', 30_000)
  expect(await save(page)).toBe(true)
  await expect(page.locator('[data-testid="toast"]', { hasText: HINT }).last()).toBeVisible({ timeout: 10_000 })
})
