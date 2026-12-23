/**
 * Sequencer — the drum/step grid (#382), in the view Settings › Grid chooses.
 *
 * Both views are drawn and edited from the bar's own tree (`ExactStepGrid`, #2458, #2295):
 *
 *   - **Exact** draws each `,` part at its own divisions, with no equal columns;
 *   - **LCM** lines every row of the stack up on one set of columns, the finest split any row
 *     needs (#2296). There is no step cap: zoom handles width.
 *
 * A click in either goes through the same step writer, so the two views write the same code:
 * `~` rests, `*k` for even hits and `@k` for holds (#2432). Velocity is read, not edited (#2606).
 */
import * as React from 'react'

import { ExactStepGrid } from './ExactStepGrid'
import { useGridMode } from './gridMode'
import type { ResolutionControlProps } from './ResolutionControl'

export interface SequencerGridProps {
  onResolution?: (r: ResolutionControlProps | null) => void
  /** a sentence shown over the grid: why a rhythm line is drawn without its chords (#2120) */
  notice?: string | null
}

export function SequencerGrid(props: SequencerGridProps = {}): React.ReactElement {
  const mode = useGridMode()
  // the Slots control is lifted by the grid itself: a snap over the tree, never a write (#2526)
  return <ExactStepGrid notice={props.notice ?? null} onResolution={props.onResolution} shared={mode === 'lcm'} />
}
