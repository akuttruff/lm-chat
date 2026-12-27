import type { CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Sparkles } from 'lucide-react'
import type { LookupPick } from '../hooks/useSelectionLookup'

/** Past this many words the selection is a passage rather than a term. */
const PASSAGE_WORDS = 8
/** Past this many characters the docked bar shows the phrase cut short. */
const QUOTE_CHARS = 28
const CHIP_HEIGHT = 34
const GAP = 8

function quoted(phrase: string): string {
  const flat = phrase.replace(/\s+/g, ' ').trim()
  return flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS - 1).trimEnd()}…` : flat
}

/**
 * The "Explain" button for a selection in a reply.
 *
 * With a mouse it floats just above the selection's end. On a touch screen
 * it is docked at the bottom of the thread instead, above the message box:
 * the system's Copy / Look Up menu sits beside the selection, above it or
 * below it as room allows, so any spot next to the selection can end up
 * under that menu, while the thread's bottom edge never does.
 */
export default function LookupChip({ pick, docked, onOpen }: { pick: LookupPick; docked: boolean; onOpen: () => void }) {
  const words = pick.phrase.split(/\s+/).length
  const label = words > PASSAGE_WORDS ? 'Explain this passage' : 'Explain'
  const button = (style?: CSSProperties) => (
    <button
      type="button"
      className={docked ? 'lookup-chip docked' : 'lookup-chip'}
      style={style}
      // Pressing a button would take the selection away before the click.
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onOpen}
    >
      <Sparkles size={14} aria-hidden="true" />
      <span>{label}</span>
      {docked && words <= PASSAGE_WORDS && <span className="lookup-chip-quote">“{quoted(pick.phrase)}”</span>}
    </button>
  )
  // Docked: rendered in place, at the bottom of the thread it belongs to.
  if (docked) return button()
  const top = Math.max(pick.rect.top - CHIP_HEIGHT - GAP, GAP)
  const left = Math.min(Math.max(pick.rect.right - 60, GAP), window.innerWidth - 180)
  return createPortal(button({ top, left }), document.body)
}
