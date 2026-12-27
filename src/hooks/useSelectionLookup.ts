import { useCallback, useEffect, useState } from 'react'
import type { RefObject } from 'react'

/** The longest selection that can be looked up; the server refuses more. */
export const MAX_LOOKUP_CHARS = 500
/** How long the selection must sit still before the chip shows: handles being dragged on a phone fire many changes. */
const SETTLE_MS = 180

/** A phrase selected in a finished reply, and where it sits on screen. */
export interface LookupPick {
  phrase: string
  /** The sentence the phrase is in, for context; the phrase itself when it can't be found. */
  sentence: string
  messageId: string
  /** The selection's box, in viewport coordinates. */
  rect: { top: number; bottom: number; left: number; right: number }
}

/**
 * The sentence of `text` that holds `phrase`: split at sentence ends, the
 * first one containing it, or the run of sentences it spans.
 */
export function sentenceAround(text: string, phrase: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const p = phrase.replace(/\s+/g, ' ').trim()
  const at = flat.indexOf(p)
  if (!p || at < 0) return p
  const ends = /[.!?](?=\s|$)/g
  let start = 0
  let end = flat.length
  for (let m = ends.exec(flat); m; m = ends.exec(flat)) {
    const after = m.index + 1
    if (after <= at) start = after
    else if (after >= at + p.length) { end = after; break }
  }
  return flat.slice(start, end).trim()
}

/** The finished reply text holding this node, if any: inside `root`, an assistant bubble's rendered Markdown. */
function replyOf(node: Node | null, root: HTMLElement): { md: Element; messageId: string } | null {
  const el = node instanceof Element ? node : node?.parentElement
  const md = el?.closest('.msg.assistant .bubble .md')
  const msg = md?.closest<HTMLElement>('.msg.assistant[data-message-id]')
  if (!md || !msg || !root.contains(md) || !msg.dataset.messageId) return null
  return { md, messageId: msg.dataset.messageId }
}

/** What the current selection offers to look up, or null when it isn't a phrase in one finished reply. */
export function pickFrom(selection: Selection | null, root: HTMLElement | null): LookupPick | null {
  if (!selection || !root || selection.isCollapsed || selection.rangeCount === 0) return null
  const phrase = selection.toString().replace(/\s+/g, ' ').trim()
  if (!phrase || phrase.length > MAX_LOOKUP_CHARS) return null
  const a = replyOf(selection.anchorNode, root)
  const b = replyOf(selection.focusNode, root)
  if (!a || !b || a.md !== b.md) return null
  const range = selection.getRangeAt(0)
  // The paragraph or list item it is in, for the sentence; the whole reply if it spans several.
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  const block = start?.closest('p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6') ?? a.md
  // A range's own box where the browser gives one, else its start's element.
  const box = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : (start ?? a.md).getBoundingClientRect()
  return {
    phrase,
    sentence: sentenceAround(block.textContent ?? '', phrase),
    messageId: a.messageId,
    rect: { top: box.top, bottom: box.bottom, left: box.left, right: box.right },
  }
}

/**
 * Watch the selection inside `root` and offer what it holds for lookup once
 * it settles. A mouse drag counts once the button is up, so the chip doesn't
 * chase the pointer. `clear` hides the offer, e.g. once the chip is used.
 */
export default function useSelectionLookup(root: RefObject<HTMLElement | null>): { pick: LookupPick | null; clear: () => void } {
  const [pick, setPick] = useState<LookupPick | null>(null)
  const clear = useCallback(() => setPick(null), [])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let pressing = false
    const look = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (pressing) return
        setPick(pickFrom(document.getSelection(), root.current))
      }, SETTLE_MS)
    }
    const down = (e: PointerEvent): void => { if (e.pointerType === 'mouse') pressing = true }
    const up = (): void => { if (pressing) { pressing = false; look() } }
    // Scrolling moves the selection; the chip follows it once it settles.
    const scrolled = (): void => { setPick(null); look() }
    document.addEventListener('selectionchange', look)
    document.addEventListener('pointerdown', down)
    document.addEventListener('pointerup', up)
    const el = root.current
    el?.addEventListener('scroll', scrolled, { passive: true })
    return () => {
      clearTimeout(timer)
      document.removeEventListener('selectionchange', look)
      document.removeEventListener('pointerdown', down)
      document.removeEventListener('pointerup', up)
      el?.removeEventListener('scroll', scrolled)
    }
  }, [root])

  return { pick, clear }
}
