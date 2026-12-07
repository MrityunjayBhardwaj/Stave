/**
 * #2668 — the Song timeline canvas can't read CSS custom properties, so its
 * palette is picked in JS from the resolved app theme. These lock the selector
 * to the right palette per theme and guard that the light palette is actually
 * light (a dark value here would reproduce the original bug: a dark timeline in
 * light mode).
 */
import { describe, it, expect } from 'vitest'
import { timelineThemeFor, LIGHT_THEME, DEFAULT_THEME } from '../SongTimelineCanvas'

/** Mean channel brightness (0–255) of a `#rrggbb` hex. */
function brightness(hex: string): number {
  const h = hex.replace('#', '')
  const r = parseInt(h.slice(0, 2), 16)
  const g = parseInt(h.slice(2, 4), 16)
  const b = parseInt(h.slice(4, 6), 16)
  return (r + g + b) / 3
}

describe('timelineThemeFor (#2668)', () => {
  it('returns the light palette in light mode', () => {
    expect(timelineThemeFor('light')).toBe(LIGHT_THEME)
  })

  it('returns the dark palette in dark mode', () => {
    expect(timelineThemeFor('dark')).toBe(DEFAULT_THEME)
  })

  it('the two palettes are distinct', () => {
    expect(LIGHT_THEME).not.toBe(DEFAULT_THEME)
    expect(LIGHT_THEME.background).not.toBe(DEFAULT_THEME.background)
  })

  it('the light surface is light and the dark surface is dark', () => {
    // The whole point of the fix: in light mode the timeline background must be
    // light. If someone edits LIGHT_THEME.background to a dark value, this reds.
    expect(brightness(LIGHT_THEME.background)).toBeGreaterThan(200)
    expect(brightness(DEFAULT_THEME.background)).toBeLessThan(60)
  })
})
