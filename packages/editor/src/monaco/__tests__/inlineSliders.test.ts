/**
 * #2162 — who has the keyboard once an inline slider is let go. A drag takes focus from
 * the code, and the re-evaluation after it removes the slider that holds it, so focus
 * fell to the page and ⌘Z reached nothing. `inline-slider.spec.ts` presses the real keys;
 * here are the ways a drag can end and the devices a browser run does not cover.
 *
 * The code editor is its text field and nothing more: focused, it has text focus.
 */
import type * as Monaco from 'monaco-editor'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeEditor } from '../../codeView/__tests__/fakeEditor'
import { registerMonacoNamespace } from '../../workspace/editorRegistry'
import { TOUCH_POINTER_QUERY } from '../../workspace/usePhone'
import { addInlineSliders, type InlineSlidersHandle } from '../inlineSliders'

class Range {
  constructor(
    public startLineNumber: number,
    public startColumn: number,
    public endLineNumber: number,
    public endColumn: number,
  ) {}
  getStartPosition = () => ({ lineNumber: this.startLineNumber, column: this.startColumn })
  getEndPosition = () => ({ lineNumber: this.endLineNumber, column: this.endColumn })
  isEmpty = () => this.startColumn === this.endColumn
}
const monaco = {
  Range,
  editor: { TrackedRangeStickiness: {}, ContentWidgetPositionPreference: {} },
} as unknown as typeof Monaco

const DOC = 's("bd").gain(slider(0.5, 0, 1))'
const AT = DOC.indexOf('0.5')

let code: HTMLTextAreaElement
let elsewhere: HTMLInputElement
let handle: InlineSlidersHandle | null

function draw(): void {
  const f = fakeEditor(DOC)
  const model = { ...f.editor.getModel()!, getOffsetAt: (p: { column: number }) => p.column - 1 }
  const editor = {
    getModel: () => model,
    focus: () => code.focus(),
    hasTextFocus: () => document.activeElement === code,
    createDecorationsCollection: (initial: { range: Range }[]) => {
      let ranges = initial.map((d) => d.range)
      return {
        getRange: (i: number) => ranges[i] ?? null,
        getRanges: () => [...ranges],
        set: (next: { range: Range }[]) => (ranges = next.map((d) => d.range)),
        clear: () => (ranges = []),
      }
    },
    addContentWidget: (w: Monaco.editor.IContentWidget) => document.body.appendChild(w.getDomNode()),
    removeContentWidget: (w: Monaco.editor.IContentWidget) => w.getDomNode().remove(),
    layoutContentWidget: () => undefined,
    onDidChangeModelContent: model.onDidChangeContent,
  } as unknown as Monaco.editor.IStandaloneCodeEditor
  handle = addInlineSliders(editor, monaco, [{ type: 'slider', from: AT, to: AT + 3, value: '0.5', min: 0, max: 1 }])
}

const slider = () => document.querySelector<HTMLInputElement>('[data-stave-slider] input')!
const pointer = (type: string, clientX: number) => new MouseEvent(type, { bubbles: true, clientX })

/** the pointer goes down on the slider, which takes focus as a browser gives it */
function press(): void {
  slider().dispatchEvent(pointer('pointerdown', 10))
  slider().focus()
}
function moveTo(value: string): void {
  slider().value = value
  slider().dispatchEvent(new Event('input'))
}
/** what the evaluation after a release does: this slider goes, a new one is drawn */
function redraw(): void {
  handle?.cleanup()
  draw()
}

describe('the keyboard after an inline slider (#2162)', () => {
  beforeEach(() => {
    registerMonacoNamespace(monaco)
    code = document.body.appendChild(document.createElement('textarea'))
    elsewhere = document.body.appendChild(document.createElement('input'))
    draw()
  })
  afterEach(() => {
    handle?.cleanup()
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  })

  it.each([
    ['the pointer is let go', () => window.dispatchEvent(pointer('pointerup', 30))],
    ['a click on its track moves the slider without a drag', () => window.dispatchEvent(pointer('pointerup', 10))],
    ['the browser cancels the pointer', () => window.dispatchEvent(pointer('pointercancel', 0))],
    ['the sliders are redrawn under the pointer', redraw],
  ])('goes back to the code when %s', (_how, end) => {
    press()
    moveTo('0.7')
    end()
    expect(document.activeElement).toBe(code)
    redraw()
    expect(document.activeElement).toBe(code)
  })

  it('goes back when the drag had nothing to write: the slider was already at its end', () => {
    press()
    window.dispatchEvent(pointer('pointerup', 30))
    expect(document.activeElement).toBe(code)
  })

  it('goes back when the browser gave the pressed slider no focus, as Safari does', () => {
    slider().dispatchEvent(pointer('pointerdown', 10))
    moveTo('0.7')
    window.dispatchEvent(pointer('pointerup', 30))
    expect(document.activeElement).toBe(code)
  })

  it('stays where something else took it during the drag', () => {
    press()
    moveTo('0.7')
    elsewhere.focus()
    window.dispatchEvent(pointer('pointerup', 30))
    redraw()
    expect(document.activeElement).toBe(elsewhere)
  })

  it('stays on a slider picked up for the arrow keys, by a press that moved nothing', () => {
    press()
    window.dispatchEvent(pointer('pointerup', 10))
    moveTo('0.501')
    expect(document.activeElement).toBe(slider())
  })

  // focusing the code on a touch device opens the on-screen keyboard (#2017)
  it.each([
    ['goes back to the code it was taken from', true],
    ['is not summoned when the code did not have it', false],
  ])('on a touch device %s', (_what, typing) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === TOUCH_POINTER_QUERY }))
    if (typing) code.focus()
    press()
    moveTo('0.7')
    window.dispatchEvent(pointer('pointerup', 30))
    expect(document.activeElement === code).toBe(typing)
  })
})
