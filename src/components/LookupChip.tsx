import { createPortal } from 'react-dom'
import { Sparkles } from 'lucide-react'
import type { LookupPick } from '../hooks/useSelectionLookup'

/** Past this many words the selection is a passage rather than a term. */
const PASSAGE_WORDS = 8
const CHIP_HEIGHT = 34
const GAP = 8

/**
 * The "Explain" button beside a selection in a reply. With a mouse it sits
 * above the selection's end; on a touch screen it sits below, since the
 * system's own Copy / Look Up menu takes the space above.
 */
export default function LookupChip({ pick, below, onOpen }: { pick: LookupPick; below: boolean; onOpen: () => void }) {
  const words = pick.phrase.split(/\s+/).length
  const top = below
    ? Math.min(pick.rect.bottom + GAP, window.innerHeight - CHIP_HEIGHT - GAP)
    : Math.max(pick.rect.top - CHIP_HEIGHT - GAP, GAP)
  const left = Math.min(Math.max(pick.rect.right - 60, GAP), window.innerWidth - 180)
  return createPortal(
    <button
      type="button"
      className="lookup-chip"
      style={{ top, left }}
      // Pressing a button would take the selection away before the click.
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onOpen}
    >
      <Sparkles size={14} aria-hidden="true" />
      {words > PASSAGE_WORDS ? 'Explain this passage' : 'Explain'}
    </button>,
    document.body,
  )
}
