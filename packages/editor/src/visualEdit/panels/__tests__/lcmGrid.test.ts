/**
 * The shared-column (LCM) view on the bar's tree (#2296, #2432, #2323).
 *
 * Every row of a `,` stack is cut at the finest division any row needs, so all rows line up on
 * one set of columns; a click on a column goes through the same step writer as Exact
 * (`cellEdit`). Each written result is played back through Strudel's own mini parser.
 */
import { describe, expect, it } from 'vitest'
import { mini as reifyMini } from '@strudel/mini/mini.mjs'
import { applyStepEdit } from '../../../codeView/stepEdit'
import { cellAt, cellEdit, exactGridOf, type ExactGrid } from '../exactGrid'

type Ok = Extract<ExactGrid, { ok: true }>
const open = (mini: string, shared: boolean): Ok => {
  const g = exactGridOf(mini, [], 1, shared)
  if (!g.ok) throw new Error(`${mini}: ${g.why}`)
  return g
}
const rowOf = (g: Ok, sound: string) => g.rows.find((r) => r.sound === sound)!
const order = (g: Ok, part: number) => g.rows.filter((r) => r.part === part).map((r) => r.sound)

/** what a click on `sound`'s column `k` (0-based, in bar 0) writes, or why not */
function click(mini: string, sound: string, k: number, shared: boolean): string {
  const g = open(mini, shared)
  const row = rowOf(g, sound)
  const cell = row.cells.filter((c) => c.bar === 0)[k]
  const r = cellEdit(mini, g.trees, row, order(g, row.part), cell)
  return r.ok ? applyStepEdit(mini, r.edit) : `refused: ${r.why}`
}

/** onsets in cycle 0 of every `sound` hap Strudel plays */
function onsets(text: string, sound: string): number[] {
  const pat = reifyMini(text) as { queryArc: (a: number, b: number) => { whole: { begin: unknown }; value: unknown }[] }
  return pat
    .queryArc(0, 1)
    .filter((h) => h.value === sound)
    .map((h) => Number(h.whole.begin))
    .sort((a, b) => a - b)
}

describe('LCM rows share one set of columns', () => {
  it('cuts a one-step row at the stack’s finest division', () => {
    const g = open('bd, hh*12', true)
    expect(rowOf(g, 'bd').cells).toHaveLength(12)
    expect(rowOf(g, 'hh').cells).toHaveLength(12)
    // the same pattern in Exact: each part keeps its own division
    expect(rowOf(open('bd, hh*12', false), 'bd').cells).toHaveLength(1)
  })

  it('lines every row up: the k-th column starts at the same time in each row', () => {
    const g = open('bd sd, hh*3', true)
    const starts = g.rows.map((r) => r.cells.map(cellAt))
    expect(starts[0]).toEqual(starts[1])
    expect(starts[0]).toHaveLength(6)
  })

  // the old column reader opened the held forms at 2 and 3 columns: the grid shrank under the pointer
  it.each([
    ['[bd ~ sd ~]', 4],
    ['[bd _ sd ~]', 4],
    ['hh [sd ~ ~] hh', 9],
    ['hh [sd _ ~] hh', 9],
    ['hh [sd@2 ~] hh', 9],
  ])('keeps a held note inside brackets at its columns (#2323): %s', (mini, columns) => {
    expect(open(mini, true).rows.map((r) => r.cells.length)).toEqual(open(mini, true).rows.map(() => columns))
  })
})

describe('an LCM click writes what the same click writes in Exact (#2432)', () => {
  // the issue's measured table: the old column writer wrote `_` holds and a full write-out
  it.each([
    [5, '[bd ~ ~ ~ ~ bd ~ ~ ~ ~ ~ ~], hh*12', [0, 5 / 12]],
    [6, 'bd*2, hh*12', [0, 1 / 2]],
  ])('column %i of bd in "bd, hh*12"', (k, expected, plays) => {
    const lcm = click('bd, hh*12', 'bd', k, true)
    expect(lcm).toBe(expected)
    expect(lcm).not.toContain('_')
    // Exact draws bd as one step; the same place (a split part-way through it) writes the same
    const g = open('bd, hh*12', false)
    const row = rowOf(g, 'bd')
    const at = rowOf(open('bd, hh*12', true), 'bd').cells[k]
    const r = cellEdit('bd, hh*12', g.trees, row, order(g, row.part), at)
    expect(r.ok && applyStepEdit('bd, hh*12', r.edit)).toBe(expected)
    // and Strudel plays the kick where the column is
    expect(onsets(lcm, 'bd')).toEqual(plays)
  })
})
