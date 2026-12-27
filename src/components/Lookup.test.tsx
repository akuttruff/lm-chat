import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import ChatThread from './ChatThread.tsx'
import LookupPanel from './LookupPanel.tsx'
import { pickFrom, sentenceAround } from '../hooks/useSelectionLookup.ts'
import type { LookupPick } from '../hooks/useSelectionLookup.ts'
import { chatQuestion } from '../lib/lookup.ts'
import type { Message } from '../types.ts'

/** The lookup route's stream, with the explanation in these pieces. */
function lookupStream(pieces: string[]): Response {
  const body = [...pieces.map((text) => `data: ${JSON.stringify({ type: 'delta', text })}\n\n`), 'data: {"type":"done"}\n\n'].join('')
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

/** Select the first occurrence of `phrase` in `el`'s text. */
function select(el: Element, phrase: string): void {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const at = n.textContent!.indexOf(phrase)
    if (at < 0) continue
    const range = document.createRange()
    range.setStart(n, at)
    range.setEnd(n, at + phrase.length)
    const sel = document.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    return
  }
  throw new Error(`"${phrase}" not found`)
}

const pick: LookupPick = {
  phrase: 'fork / exec', sentence: "It's inherited at fork / exec time.", messageId: 'a1',
  rect: { top: 100, bottom: 120, left: 40, right: 140 },
}

/** matchMedia answering these queries true. */
function media(trueFor: string[]): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: trueFor.includes(query), media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  }))
}

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  vi.unstubAllGlobals()
})

describe('what a selection offers', () => {
  function replyDom(): HTMLElement {
    const root = document.createElement('div')
    root.innerHTML = `
      <div class="msg user"><div class="bubble">how do env vars work?</div></div>
      <div class="msg assistant" data-message-id="a1"><div class="bubble"><div class="md">
        <p>Every process has an environment. It's inherited at <code>fork</code> / <code>exec</code> time. Children get a copy.</p>
      </div></div></div>
      <div class="msg assistant" data-message-id="a2"><div class="bubble">still streaming</div></div>`
    document.body.appendChild(root)
    return root
  }

  it('a phrase in a finished reply, with its sentence and reply id', () => {
    const root = replyDom()
    select(root.querySelector('.md p')!, 'inherited at ')
    const got = pickFrom(document.getSelection(), root)
    expect(got).toMatchObject({ phrase: 'inherited at', messageId: 'a1', sentence: "It's inherited at fork / exec time." })
    root.remove()
  })

  it('nothing for your own message, a reply still streaming, or too much', () => {
    const root = replyDom()
    select(root.querySelector('.msg.user')!, 'env vars')
    expect(pickFrom(document.getSelection(), root)).toBeNull()
    select(root.querySelector('[data-message-id="a2"]')!, 'streaming')
    expect(pickFrom(document.getSelection(), root)).toBeNull()
    const p = root.querySelector('.md p')!
    p.append(' ' + 'word '.repeat(120))
    select(p, 'word '.repeat(110))
    expect(pickFrom(document.getSelection(), root)).toBeNull()
    root.remove()
  })

  it('the sentence holding a phrase, or the run of sentences it spans', () => {
    const text = 'One thing. It is inherited at fork / exec time. Then more.'
    expect(sentenceAround(text, 'fork / exec')).toBe('It is inherited at fork / exec time.')
    expect(sentenceAround(text, 'thing. It is')).toBe('One thing. It is inherited at fork / exec time.')
    expect(sentenceAround(text, 'missing')).toBe('missing')
  })
})

describe('the lookup panel', () => {
  it('streams the explanation in for the selected phrase', async () => {
    const fetchMock = vi.fn(async () => lookupStream(['Two system calls: ', 'fork copies, exec replaces.']))
    vi.stubGlobal('fetch', fetchMock)
    render(<LookupPanel pick={pick} conversationId="c1" layout="popover" onClose={() => {}} />)
    expect(await screen.findByText('Two system calls: fork copies, exec replaces.')).toBeTruthy()
    expect(screen.getByRole('dialog', { name: 'Explain: fork / exec' })).toBeTruthy()
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as Record<string, unknown>
    expect(body).toEqual({ conversationId: 'c1', messageId: 'a1', phrase: 'fork / exec', sentence: pick.sentence })
  })

  it('a follow-up sends the explanation and the question, and shows the answer', async () => {
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return lookupStream([bodies.length === 1 ? 'Copies, then replaces.' : 'fork comes first.'])
    }))
    render(<LookupPanel pick={pick} conversationId="c1" layout="popover" onClose={() => {}} />)
    await screen.findByText('Copies, then replaces.')
    const box = screen.getByRole('textbox', { name: 'Ask a follow-up' })
    fireEvent.change(box, { target: { value: 'Which comes first?' } })
    fireEvent.submit(box.closest('form')!)
    expect(await screen.findByText('fork comes first.')).toBeTruthy()
    expect(screen.getByText('Which comes first?')).toBeTruthy()
    expect(bodies[1]).toMatchObject({ explanation: 'Copies, then replaces.', followups: [], question: 'Which comes first?' })
  })

  it('Escape closes it and stops the request', async () => {
    let signal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined
      return new Promise<Response>(() => { /* never answers */ })
    }))
    const onClose = vi.fn()
    const { unmount } = render(<LookupPanel pick={pick} conversationId="c1" layout="popover" onClose={onClose} />)
    expect(screen.getByText('Looking it up…')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
    unmount()
    expect(signal!.aborted).toBe(true)
  })

  it('"Ask in chat" sends the question to the thread and closes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => lookupStream(['Copies, then replaces.'])))
    const onAsk = vi.fn()
    const onClose = vi.fn()
    render(<LookupPanel pick={pick} conversationId="c1" layout="sheet" onClose={onClose} onAskInChat={onAsk} />)
    await screen.findByText('Copies, then replaces.')
    fireEvent.click(screen.getByRole('button', { name: 'Ask in chat' }))
    expect(onAsk).toHaveBeenCalledWith('What does "fork / exec" mean in your reply above?')
    expect(onClose).toHaveBeenCalled()
    expect(chatQuestion('exec', [{ q: 'And fork?', a: '...' }])).toBe('About "exec" in your reply above: And fork?')
  })

  it('an error from the server is shown', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'choose a model in Settings first' }), { status: 409 })))
    render(<LookupPanel pick={pick} conversationId="c1" layout="popover" onClose={() => {}} />)
    expect((await screen.findByRole('alert')).textContent).toBe('choose a model in Settings first')
  })
})

describe('looking up from the thread', () => {
  const messages: Message[] = [
    { id: 'u1', role: 'user', text: 'how do env vars work?' },
    { id: 'a1', role: 'assistant', text: "It's inherited at fork / exec time." },
  ]

  async function openFromThread(): Promise<void> {
    vi.stubGlobal('fetch', vi.fn(async () => lookupStream(['Copies, then replaces.'])))
    render(<ChatThread messages={messages} conversationId="c1" />)
    const md = await waitFor(() => {
      const el = document.querySelector('[data-message-id="a1"] .md p')
      if (!el?.textContent?.includes('fork')) throw new Error('not rendered yet')
      return el
    })
    act(() => {
      select(md, 'inherited at')
      document.dispatchEvent(new Event('selectionchange'))
    })
    fireEvent.click(await screen.findByRole('button', { name: /^Explain/ }))
    await screen.findByText('Copies, then replaces.')
  }

  it('with a mouse on a wide screen, the chip opens a popover', async () => {
    media(['(min-width: 900px)'])
    await openFromThread()
    expect(document.querySelector('.lookup-pop')).toBeTruthy()
    expect(document.querySelector('.lookup-sheet')).toBeNull()
  })

  it('on a touch screen, even a wide one, it opens a sheet', async () => {
    media(['(min-width: 900px)', '(pointer: coarse)'])
    await openFromThread()
    expect(document.querySelector('.lookup-sheet')).toBeTruthy()
  })

  it('on a touch screen the chip docks at the thread\'s bottom, naming the phrase', async () => {
    media(['(pointer: coarse)'])
    vi.stubGlobal('fetch', vi.fn(async () => lookupStream(['Copies, then replaces.'])))
    render(<ChatThread messages={messages} conversationId="c1" />)
    const md = await waitFor(() => {
      const el = document.querySelector('[data-message-id="a1"] .md p')
      if (!el?.textContent?.includes('fork')) throw new Error('not rendered yet')
      return el
    })
    act(() => {
      select(md, 'inherited at')
      document.dispatchEvent(new Event('selectionchange'))
    })
    const chip = await screen.findByRole('button', { name: /^Explain/ })
    expect(chip.classList.contains('docked')).toBe(true)
    expect(chip.parentElement?.classList.contains('thread-wrap')).toBe(true)
    expect(chip.textContent).toContain('“inherited at”')
  })

  it('no chip for your own message', async () => {
    render(<ChatThread messages={messages} conversationId="c1" />)
    act(() => {
      select(document.querySelector('.msg.user')!, 'env vars')
      document.dispatchEvent(new Event('selectionchange'))
    })
    await new Promise((r) => setTimeout(r, 300))
    expect(screen.queryByRole('button', { name: /Explain/ })).toBeNull()
  })
})
