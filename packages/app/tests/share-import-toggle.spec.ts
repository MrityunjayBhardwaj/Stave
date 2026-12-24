/**
 * The share-import "Add to this project" toggle (#2671).
 *
 * Opening a share link offers a confirm with a toggle at the bottom:
 *  - OFF (default): the share is imported as a NEW project (the long-standing behavior).
 *  - ON: the share's files are added to the project you have open, under
 *    `shared/<when it was shared>/`, with the last file opened.
 *
 * WHY A BROWSER TEST. Placement is unit-tested (`importPlacement.test.ts`) and the dialog
 * resolution is unit-tested (`host.test.ts`); only the app shows that the toggle routes the
 * import to the right path — a new project vs. the open project's files + tree + editor.
 */
import { test, expect, type Page } from '@playwright/test'
import { gzipSync } from 'node:zlib'
import { waitForEditorLoaded, editorValue } from './_appBoot'
import { folderNameFor } from '../src/importPlacement'

const SHARED_AT = new Date(2026, 10, 3, 14, 5).getTime()
const FILES = [
  { id: 'one', path: 'first.strudel', language: 'strudel', content: '$: s("bd sd") // first' },
  { id: 'two', path: 'second.strudel', language: 'strudel', content: '$: s("hh*4") // second' },
  { id: 'three', path: 'last.strudel', language: 'strudel', content: '$: note("c3 e3") // last' },
]

function shareLink(): string {
  const manifest = {
    schemaVersion: 1,
    project: { name: 'Three files', sharedAt: SHARED_AT },
    files: FILES,
    fileOrder: { '': FILES.map((f) => f.id) },
    subfolderOrder: {},
  }
  const b64 = gzipSync(Buffer.from(JSON.stringify(manifest))).toString('base64')
  return `/#share=${b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
}

/** every file path in the open project, read from the file tree the app renders */
const paths = (page: Page): Promise<string[]> =>
  page.evaluate(() => [...document.querySelectorAll('[data-file-tree-item]')].map((r) => r.textContent ?? ''))

/** the same without `preset/`, the visualisers the app puts in every project, so what is left is the project's own */
const ownPaths = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const bundled = document.querySelector('[data-folder-path="preset"]')?.parentElement
    return [...document.querySelectorAll('[data-file-tree-item]')]
      .filter((r) => !bundled?.contains(r))
      .map((r) => r.textContent ?? '')
  })

/** open the link as a fresh page load — changing only the `#` does not reload */
async function openLink(page: Page): Promise<void> {
  await page.goto('about:blank')
  await page.goto(shareLink(), { waitUntil: 'domcontentloaded' })
  await waitForEditorLoaded(page)
}

/** Open the share link and press Import, optionally flipping the toggle ON first. */
async function importLink(page: Page, opts: { intoProject: boolean }): Promise<void> {
  await openLink(page)
  if (opts.intoProject) await page.locator('[data-testid="dialog-toggle-input"]').check({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Import', exact: true }).click({ timeout: 30_000 })
}

test.describe('share import — "Add to this project" toggle (#2671)', () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  test('toggle defaults OFF', async ({ page }) => {
    await openLink(page)
    await expect(page.locator('[data-testid="dialog-toggle-input"]')).not.toBeChecked()
  })

  test('ON: the files go under shared/<when>/, the last opens, and what was there stays', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    await waitForEditorLoaded(page)
    const before = await paths(page)
    expect(before.length).toBeGreaterThan(0)

    await importLink(page, { intoProject: true })
    const folder = `shared/${folderNameFor(SHARED_AT)}`
    await expect.poll(() => editorValue(page), { timeout: 20_000 }).toBe(FILES[2].content)
    await expect(page.locator(`[data-folder-path="${folder}"]`)).toHaveCount(1)
    const tabs = page.locator('[data-tab-kind="editor"]')
    await expect(tabs.filter({ hasText: 'last.strudel' })).toHaveCount(1)
    await expect(tabs.filter({ hasText: 'first.strudel' })).toHaveCount(0)
    await expect(tabs.filter({ hasText: 'last.strudel' })).toHaveAttribute('data-tab-active', 'true')
    await expect(page.locator('[data-testid="toast"]', { hasText: `into ${folder}` }).last()).toBeVisible()
    const after = await paths(page)
    for (const name of before) expect(after).toContain(name)
    await expect.poll(() => new URL(page.url()).hash).toBe('')
  })

  test('ON: importing the same share again makes a second folder, not an overwrite', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    await waitForEditorLoaded(page)
    const when = folderNameFor(SHARED_AT)
    await importLink(page, { intoProject: true })
    await expect(page.locator(`[data-folder-path="shared/${when}"]`)).toHaveCount(1)
    await importLink(page, { intoProject: true })
    await expect(page.locator(`[data-folder-path="shared/${when} (2)"]`)).toHaveCount(1, { timeout: 20_000 })
    await expect(page.locator(`[data-folder-path="shared/${when}"]`)).toHaveCount(1)
  })

  test('OFF (default): imports as a new project — no shared/ folder, files at the root', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    await waitForEditorLoaded(page)

    const shared = FILES.map((f) => f.path)
    // The project we come from shows files the share does not have, so one left behind can be told apart.
    const before = await ownPaths(page)
    expect(before.filter((name) => !shared.includes(name)).length).toBeGreaterThan(0)

    await importLink(page, { intoProject: false })
    // The toast comes after the switch and the editor settles after that; read the tree only then,
    // or it could be caught before the previous project's files show up in it.
    await expect(page.locator('[data-testid="toast"]', { hasText: 'Imported Three files (shared)' }).last()).toBeVisible({ timeout: 20_000 })
    await expect(async () => {
      expect(FILES.map((f) => f.content)).toContain(await editorValue(page))
    }).toPass({ timeout: 20_000 })
    // A new project: exactly the shared files, at the root, and there is no shared/ folder.
    await expect.poll(async () => (await ownPaths(page)).sort()).toEqual([...shared].sort())
    await expect(page.locator('[data-folder-path^="shared"]')).toHaveCount(0)
  })

  test('cancel changes nothing', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    await waitForEditorLoaded(page)
    const before = await paths(page)
    const code = await editorValue(page)
    await openLink(page)
    await page.getByRole('button', { name: 'Cancel', exact: true }).click({ timeout: 30_000 })
    await expect(page.locator('[data-folder-path^="shared"]')).toHaveCount(0)
    expect(await paths(page)).toEqual(before)
    expect(await editorValue(page)).toBe(code)
  })
})
