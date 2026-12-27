import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import http from 'node:http'
import type { Server } from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApi } from './api.ts'
import { Slots } from './slots.ts'
import type { SlotKind } from './slots.ts'
import { LOOKUP_PROMPT, MAX_PHRASE_CHARS, lookupInput, parseLookup, replyAround, streamLookup } from './lookup.ts'
import type { ServerConfig } from '../src/types.ts'

/** LM Studio's stream for a reply written in these pieces. */
function lmStream(pieces: string[]): string {
  return [
    ...pieces.map((content) => `data: ${JSON.stringify({ type: 'message.delta', content })}\n\n`),
    'data: {"type":"chat.end","result":{}}\n\n',
  ].join('')
}

describe('what the model is given', () => {
  it('a short reply goes whole; a long one is cut around the phrase', () => {
    expect(replyAround('short reply', 'reply')).toBe('short reply')
    const long = `${'a'.repeat(5000)} fork / exec ${'b'.repeat(5000)}`
    const cut = replyAround(long, 'fork / exec', 1000)
    expect(cut).toContain('fork / exec')
    expect(cut.startsWith('...') && cut.endsWith('...')).toBe(true)
    expect(cut.length).toBe(1006)
    // A phrase near the end keeps the window inside the reply.
    const end = replyAround(`${'a'.repeat(5000)} the end`, 'the end', 1000)
    expect(end.endsWith('the end')).toBe(true)
  })

  it('the first lookup asks what the phrase means, with its sentence', () => {
    const input = lookupInput({ reply: 'It is inherited at fork / exec time.', phrase: 'fork / exec', sentence: 'It is inherited at fork / exec time.' })
    expect(input).toContain('<reply>\nIt is inherited at fork / exec time.\n</reply>')
    expect(input).toContain('Selected: "fork / exec"')
    expect(input).toContain('In the sentence: "It is inherited at fork / exec time."')
    expect(input.trimEnd().endsWith('What does it mean here?')).toBe(true)
  })

  it('a follow-up carries the explanation and the earlier follow-ups, in order', () => {
    const input = lookupInput({
      reply: 'r', phrase: 'exec', explanation: 'Replaces the program.',
      followups: [{ q: 'And fork?', a: 'Copies the process.' }], question: 'Which comes first?',
    })
    const order = ['What does it mean here?', 'You answered: Replaces the program.', 'They asked: And fork?', 'You answered: Copies the process.', 'Now they ask: Which comes first?']
    const at = order.map((line) => input.indexOf(line))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })
})

describe('a lookup body', () => {
  const ok = { conversationId: 'c', messageId: 'm', phrase: 'exec' }
  it('needs a phrase of at most 500 characters, and the reply it came from', () => {
    expect(parseLookup({ ...ok, phrase: '  ' })).toMatch(/nothing selected/)
    expect(parseLookup({ ...ok, phrase: 'x'.repeat(MAX_PHRASE_CHARS + 1) })).toMatch(/at most 500/)
    expect(parseLookup({ phrase: 'exec' })).toMatch(/which reply/)
    expect(parseLookup(ok)).toMatchObject({ phrase: 'exec', followups: [], question: '' })
  })
  it('takes at most three follow-ups, each after an explanation', () => {
    const f = { q: 'more?', a: 'yes' }
    expect(parseLookup({ ...ok, explanation: 'e', followups: [f, f], question: 'again?' })).toMatchObject({ question: 'again?' })
    expect(parseLookup({ ...ok, explanation: 'e', followups: [f, f, f], question: 'again?' })).toMatch(/at most 3/)
    expect(parseLookup({ ...ok, question: 'why?' })).toMatch(/needs the explanation/)
  })
})

describe('streaming a lookup', () => {
  afterEach(() => vi.unstubAllGlobals())
  const config = { model: 'qwen', lmStudioUrl: 'http://lm.test', apiToken: '' } as ServerConfig

  it('takes a turn slot, asks the chat model briefly, and yields the pieces', async () => {
    let sent: Record<string, unknown> | null = null
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(lmStream(['Two ', 'calls.']), { status: 200 })
    }))
    const slots = new Slots(() => 1)
    const kinds: SlotKind[] = []
    const acquire = slots.acquire.bind(slots)
    slots.acquire = (kind, signal) => { kinds.push(kind); return acquire(kind, signal) }
    const host = { slots, capabilities: async () => ({ allowed: ['off', 'low'], default: 'low' }) }
    const out: string[] = []
    for await (const piece of streamLookup(host, config, 'input', new AbortController().signal)) out.push(piece)
    expect(out.join('')).toBe('Two calls.')
    expect(kinds).toEqual(['turn'])
    expect(slots.inUse).toBe(0)
    expect(sent).toMatchObject({ model: 'qwen', system_prompt: LOOKUP_PROMPT, input: 'input', reasoning: 'off', stream: true })
  })
})

describe('POST /api/lookup', () => {
  let server: Server
  let base: string
  let dir: string
  let api: ReturnType<typeof createApi>
  let realFetch: typeof fetch

  beforeEach(async () => {
    vi.unstubAllGlobals()
    realFetch = globalThis.fetch.bind(globalThis)
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('no LM Studio in tests'))))
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-chat-lookup-'))
    api = createApi({ dir, memoryDb: path.join(dir, 'memory.sqlite'), writingDb: path.join(dir, 'writing', 'writing.sqlite'), trackEncoder: null })
    server = http.createServer((req, res) => {
      api.middleware(req, res, () => { res.statusCode = 404; res.end('not api') })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const post = (body: unknown, signal?: AbortSignal) => realFetch(`${base}/api/lookup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  })
  const withReply = (): string => {
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [
      { id: 'u1', role: 'user', text: 'how do env vars work?' },
      { id: 'a1', role: 'assistant', text: "It's inherited at fork / exec time and passed to children." },
    ])
    return id
  }

  it('streams the explanation as delta events, then done, and stores nothing', async () => {
    const id = withReply()
    api.store.setConfig({ model: 'qwen' })
    let input = ''
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith('/api/v1/chat')) return new Response('{}', { status: 200 })
      input = String((JSON.parse(String(init?.body)) as { input: string }).input)
      return new Response(lmStream(['fork copies ', 'the process.']), { status: 200 })
    }))
    const res = await post({ conversationId: id, messageId: 'a1', phrase: 'fork / exec' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const events = (await res.text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(5)) as { type: string; text?: string })
    expect(events).toEqual([{ type: 'delta', text: 'fork copies ' }, { type: 'delta', text: 'the process.' }, { type: 'done' }])
    // The reply's text came from the store.
    expect(input).toContain("It's inherited at fork / exec time")
    expect(api.store.get(id)!.messages).toHaveLength(2)
  })

  it('refuses a bad body, a user message, an unknown reply, and no model', async () => {
    const id = withReply()
    expect((await post({ conversationId: id, messageId: 'a1', phrase: '' })).status).toBe(400)
    expect((await post({ conversationId: id, messageId: 'u1', phrase: 'env' })).status).toBe(400)
    expect((await post({ conversationId: id, messageId: 'nope', phrase: 'env' })).status).toBe(400)
    expect((await post({ conversationId: id, messageId: 'a1', phrase: 'fork' })).status).toBe(409)
  })

  it('an LM Studio failure arrives as an error event', async () => {
    const id = withReply()
    api.store.setConfig({ model: 'qwen' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'model not loaded' } }), { status: 400 })))
    const res = await post({ conversationId: id, messageId: 'a1', phrase: 'fork' })
    expect(await res.text()).toContain('"type":"error"')
  })

  it('closing the request stops the model', async () => {
    const id = withReply()
    api.store.setConfig({ model: 'qwen' })
    let modelSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      // Setting a model also loads it, through this same fetch: keep the chat call's signal.
      if (String(url).endsWith('/api/v1/chat')) modelSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }))
    const stop = new AbortController()
    const res = await post({ conversationId: id, messageId: 'a1', phrase: 'fork' }, stop.signal)
    expect(res.status).toBe(200)
    await vi.waitFor(() => expect(modelSignal).toBeDefined())
    stop.abort()
    await vi.waitFor(() => expect(modelSignal!.aborted).toBe(true))
  })
})
