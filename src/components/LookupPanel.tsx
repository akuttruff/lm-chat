import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MessageSquarePlus, X } from 'lucide-react'
import type { LookupPick } from '../hooks/useSelectionLookup'
import { MAX_FOLLOWUPS, chatQuestion } from '../lib/lookup'
import type { Followup } from '../lib/lookup'

const MarkdownText = lazy(() => import('./MarkdownText'))

const POP_WIDTH = 360
const MARGIN = 8
/** Room the popover wants below the selection before it opens above instead. */
const ROOM_BELOW = 260

/** Read the lookup's event stream, calling `onText` with each piece. */
async function readLookup(res: Response, onText: (text: string) => void): Promise<void> {
  if (!res.ok || !res.body) {
    let error = `lookup failed (${res.status})`
    try { error = ((await res.json()) as { error?: string }).error || error } catch { /* not JSON */ }
    throw new Error(error)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buf += decoder.decode(value, { stream: true })
    const frames = buf.split('\n\n')
    buf = frames.pop() ?? ''
    for (const frame of frames) {
      if (!frame.startsWith('data:')) continue
      const evt = JSON.parse(frame.slice(5)) as { type: string; text?: string; error?: string }
      if (evt.type === 'delta' && evt.text) onText(evt.text)
      if (evt.type === 'error') throw new Error(evt.error || 'the model could not answer')
    }
  }
}

/**
 * A phrase from a reply, explained. With a mouse, a popover under the
 * selection (above it when there is no room); on a touch screen, a sheet
 * from the bottom. The explanation and any follow-ups live only here: closing
 * it lets them go, and "Ask in chat" takes the question to the thread.
 */
export default function LookupPanel({ pick, conversationId, layout, onClose, onAskInChat }: {
  pick: LookupPick
  conversationId: string
  layout: 'popover' | 'sheet'
  onClose: () => void
  /** Absent while a reply is being written. */
  onAskInChat?: (text: string) => void
}) {
  const panel = useRef<HTMLDivElement>(null)
  const running = useRef<AbortController | null>(null)
  const [explanation, setExplanation] = useState('')
  const [followups, setFollowups] = useState<Followup[]>([])
  // The first explanation is asked for as the panel opens.
  const [streaming, setStreaming] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  /**
   * Ask the server; `question` is a follow-up, none for the first
   * explanation. The caller shows it as under way: the state set here comes
   * only from the answer.
   */
  const ask = useCallback(async (question?: string, before: Followup[] = [], first = '') => {
    running.current?.abort()
    const stop = new AbortController()
    running.current = stop
    try {
      const res = await fetch('/api/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId, messageId: pick.messageId, phrase: pick.phrase, sentence: pick.sentence,
          ...(question ? { explanation: first, followups: before, question } : {}),
        }),
        signal: stop.signal,
      })
      await readLookup(res, (text) => {
        if (question) setFollowups((prev) => prev.map((f, i) => (i === prev.length - 1 ? { ...f, a: f.a + text } : f)))
        else setExplanation((prev) => prev + text)
      })
    } catch (err) {
      if (!stop.signal.aborted) setError((err as Error).message)
    } finally {
      if (running.current === stop) {
        running.current = null
        setStreaming(false)
      }
    }
  }, [conversationId, pick.messageId, pick.phrase, pick.sentence])

  // The first explanation, at once; the request stops if the panel closes.
  useEffect(() => {
    void ask()
    return () => running.current?.abort()
  }, [ask])

  // Focus moves into the panel, so Escape and the keyboard go to it, and back afterward.
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null
    panel.current?.focus({ preventScroll: true })
    return () => before?.focus?.({ preventScroll: true })
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    // A press anywhere outside the popover closes it; the sheet has its backdrop.
    const onDown = (e: PointerEvent): void => {
      if (layout === 'popover' && panel.current && !panel.current.contains(e.target as Node)) onClose()
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [layout, onClose])

  const canFollowUp = !streaming && !error && explanation !== '' && followups.length < MAX_FOLLOWUPS
  const submit = (): void => {
    const q = draft.trim()
    if (!q || !canFollowUp) return
    const before = followups
    setFollowups([...before, { q, a: '' }])
    setDraft('')
    setStreaming(true)
    setError(null)
    void ask(q, before, explanation)
  }

  const heading = pick.phrase.length > 80 ? `${pick.phrase.slice(0, 80).trimEnd()}…` : pick.phrase
  const body = (
    <>
      <div className="lookup-head">
        <h2 className="lookup-phrase">“{heading}”</h2>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="lookup-body md" aria-live="polite" aria-busy={streaming}>
        {explanation === '' && streaming && <p className="lookup-wait">Looking it up…</p>}
        {explanation && <Suspense fallback={explanation}><MarkdownText text={explanation} /></Suspense>}
        {followups.map((f, i) => (
          <div key={i} className="lookup-followup">
            <p className="lookup-q">{f.q}</p>
            {f.a ? <Suspense fallback={f.a}><MarkdownText text={f.a} /></Suspense> : <p className="lookup-wait">…</p>}
          </div>
        ))}
        {error && <p className="lookup-error" role="alert">{error}</p>}
      </div>
      <form className="lookup-ask" onSubmit={(e) => { e.preventDefault(); submit() }}>
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={followups.length >= MAX_FOLLOWUPS ? 'Ask the rest in the chat' : 'Ask more…'}
          aria-label="Ask a follow-up"
          disabled={followups.length >= MAX_FOLLOWUPS}
          enterKeyHint="send"
        />
        {onAskInChat && (
          <button
            type="button"
            className="lookup-to-chat"
            onClick={() => { onAskInChat(chatQuestion(pick.phrase, followups)); onClose() }}
          >
            <MessageSquarePlus size={14} aria-hidden="true" />
            Ask in chat
          </button>
        )}
      </form>
    </>
  )

  if (layout === 'sheet') {
    return createPortal(
      <div className="overlay lookup-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
        <div className="sheet lookup-sheet" role="dialog" aria-modal="true" aria-label={`Explain: ${heading}`} tabIndex={-1} ref={panel}>
          <SwipeHandle onClose={onClose} />
          {body}
        </div>
      </div>,
      document.body,
    )
  }

  const below = window.innerHeight - pick.rect.bottom >= ROOM_BELOW
  const left = Math.min(Math.max(pick.rect.left, MARGIN), window.innerWidth - POP_WIDTH - MARGIN)
  const place = below ? { top: pick.rect.bottom + MARGIN } : { bottom: window.innerHeight - pick.rect.top + MARGIN }
  return createPortal(
    <div className="lookup-pop" role="dialog" aria-label={`Explain: ${heading}`} tabIndex={-1} ref={panel} style={{ left, ...place }}>
      {body}
    </div>,
    document.body,
  )
}

/** The sheet's grab bar: a drag down of more than a little closes it. */
function SwipeHandle({ onClose }: { onClose: () => void }) {
  const from = useRef<number | null>(null)
  return (
    <div
      className="lookup-grab"
      aria-hidden="true"
      onTouchStart={(e) => { from.current = e.touches[0]?.clientY ?? null }}
      onTouchEnd={(e) => {
        const y = e.changedTouches[0]?.clientY
        if (from.current != null && y != null && y - from.current > 60) onClose()
        from.current = null
      }}
    />
  )
}
