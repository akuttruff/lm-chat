import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import http from 'node:http'
import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import type { Server } from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createApi, createApiState, readBody } from './api.ts'
import { HealthCheck } from './health.ts'
import { wavOf } from './speech.ts'
import type { Conversation, ConversationStore, PublicConfig } from '../src/types.ts'

let server: Server
let base: string
let dir: string
let api: ReturnType<typeof createApi>
/**
 * The engine's fetch gets stubbed per test, but these helpers talk to our own
 * HTTP server -- so hold the real implementation before any stubbing.
 */
let realFetch: typeof fetch

beforeEach(async () => {
  vi.unstubAllGlobals()
  realFetch = globalThis.fetch.bind(globalThis)
  // Picking a model now loads it (model-load.ts): a test that sets one must
  // never reach the LM Studio on this machine. Tests that want an answer stub their own.
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('no LM Studio in tests'))))
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-chat-api-'))
  api = createApi({ dir, memoryDb: path.join(dir, 'memory.sqlite'), writingDb: path.join(dir, 'writing', 'writing.sqlite'), trackEncoder: null })
  server = http.createServer((req, res) => {
    api.middleware(req, res, () => { res.statusCode = 404; res.end('not api') })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address()
  base = `http://127.0.0.1:${(addr as { port: number }).port}`
})

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  fs.rmSync(dir, { recursive: true, force: true })
})

const get = (p: string) => realFetch(`${base}${p}`)
/** Poll until `check` passes, for work the API kicks off and answers before finishing. */
async function waitFor(check: () => void, ms = 3000): Promise<void> {
  const until = Date.now() + ms
  for (;;) {
    try { check(); return } catch (err) {
      if (Date.now() > until) throw err
      await new Promise((r) => setTimeout(r, 20))
    }
  }
}
const send = (p: string, method: string, body?: unknown) =>
  realFetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

describe('chat PATCH takes only settable fields', () => {
  it('ignores id, messages and timestamps, and rejects a name that is not text', async () => {
    const created = await (await send('/api/chats', 'POST')).json() as { id: string }
    await send('/api/chats/' + created.id, 'PATCH', { id: 'zzz', messages: 'x', createdAt: 1, name: 'Kept' })
    const after = await (await get('/api/chats/' + created.id)).json() as { id: string; name: string; messages: unknown[] }
    expect(after.id).toBe(created.id)
    expect(after.name).toBe('Kept')
    expect(Array.isArray(after.messages)).toBe(true)
    expect((await send('/api/chats/' + created.id, 'PATCH', { name: 5 })).status).toBe(400)
  })

  it('answers an oversized body with a 400 instead of dropping the connection', async () => {
    const created = await (await send('/api/chats', 'POST')).json() as { id: string }
    const huge = 'x'.repeat(220 * 1024 * 1024)
    const res = await send('/api/chats/' + created.id, 'PATCH', { name: huge })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toMatch(/too large/)
  })
})

describe('reading a body', () => {
  it('decodes a character split across two chunks whole', async () => {
    const bytes = Buffer.from(JSON.stringify({ name: 'caf\u00e9 \u{1F319}' }))
    const cut = bytes.indexOf(0xf0) + 2 // the middle of the moon's four bytes
    const req = Readable.from([bytes.subarray(0, cut), bytes.subarray(cut)]) as unknown as IncomingMessage
    expect(await readBody(req)).toEqual({ name: 'caf\u00e9 \u{1F319}' })
  })
})

describe('what a config reload keeps', () => {
  /** A second API over the same state, as Vite makes when it re-runs the config. */
  async function serve(own: ReturnType<typeof createApi>): Promise<{ url: string; close: () => Promise<void> }> {
    const srv = http.createServer((req, res) => own.middleware(req, res, () => { res.statusCode = 404; res.end() }))
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    return {
      url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
      close: () => new Promise<void>((r) => srv.close(() => r())),
    }
  }

  it('the chats kept for Undo', async () => {
    const options = { dir: path.join(dir, 'reload'), memoryDb: path.join(dir, 'memory.sqlite'), trackEncoder: null }
    const state = createApiState(options)
    const first = await serve(createApi(options, state))
    const second = await serve(createApi(options, state))
    try {
      const id = state.store.getConversations().activeId!
      state.store.setMessages(id, [{ id: 'u1', role: 'user', text: 'keep me' }])
      expect((await realFetch(`${first.url}/api/chats/${id}`, { method: 'DELETE' })).status).toBe(200)
      // The client only held it in outline; the reloaded API still has it whole.
      const restored = await realFetch(`${second.url}/api/chats/restore`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, messages: [], messagesOmitted: true }),
      })
      expect(restored.status).toBe(200)
      expect(state.store.get(id)!.messages[0]!.text).toBe('keep me')
    } finally {
      await first.close()
      await second.close()
    }
  })
})

describe('what moves a chat up the list', () => {
  it('starring, renaming or filing a chat leaves its time alone; sending a message does not', async () => {
    const created = await (await send('/api/chats', 'POST')).json() as { id: string; updatedAt: number }
    api.store.setMessages(created.id, [{ id: 'u1', role: 'user', text: 'hi' }])
    const before = api.store.get(created.id)!.updatedAt
    await new Promise((r) => setTimeout(r, 5))
    await send('/api/chats/' + created.id, 'PATCH', { starred: true })
    await send('/api/chats/' + created.id, 'PATCH', { name: 'Renamed' })
    await send('/api/chats/' + created.id, 'PATCH', { folderId: null })
    expect(api.store.get(created.id)!.updatedAt).toBe(before)
    api.store.setMessages(created.id, [{ id: 'u1', role: 'user', text: 'hi' }, { id: 'u2', role: 'user', text: 'again' }])
    expect(api.store.get(created.id)!.updatedAt).toBeGreaterThan(before)
  })
})

describe('config', () => {
  it('never returns the token', async () => {
    api.store.setConfig({ apiToken: 'sk-lm-SECRET' })
    const body = await (await get('/api/config')).json() as PublicConfig
    expect(body.hasToken).toBe(true)
    expect(JSON.stringify(body)).not.toMatch(/SECRET/)
  })

  it('accepts a token without echoing it back', async () => {
    const res = await send('/api/config', 'PUT', { apiToken: 'sk-lm-NEW', model: 'qwen' })
    const body = await res.json() as PublicConfig
    expect(body.hasToken).toBe(true)
    expect(JSON.stringify(body)).not.toMatch(/sk-lm-NEW/)
    expect(api.store.getConfig().apiToken).toBe('sk-lm-NEW')
  })

  it('leaves the stored token alone when none is sent', async () => {
    api.store.setConfig({ apiToken: 'sk-lm-KEEP' })
    await send('/api/config', 'PUT', { model: 'other' })
    expect(api.store.getConfig().apiToken).toBe('sk-lm-KEEP')
    expect(api.store.getConfig().model).toBe('other')
  })

  it('clears the token when an empty string is sent', async () => {
    api.store.setConfig({ apiToken: 'sk-lm-GONE' })
    await send('/api/config', 'PUT', { apiToken: '' })
    expect(api.store.getConfig().apiToken).toBe('')
  })
})

describe('speech', () => {
  /** Stand in for the speech server: answer with fake audio, or fail as asked. */
  function stubVoice(answer: () => Promise<Response> = async () => new Response(Buffer.alloc(2000, 7))) {
    const calls: { url: string; body: Record<string, unknown> }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return answer()
    }))
    return calls
  }

  it('reads a piece aloud in the voice chosen in Settings, and returns it as WAV', async () => {
    api.store.setConfig({ speechVoice: 'bf_emma', speechSpeed: '1.1' })
    const calls = stubVoice()
    const res = await send('/api/speech', 'POST', { text: 'Hello there.' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('audio/wav')
    expect((await res.arrayBuffer()).byteLength).toBe(2000)
    expect(calls[0]!.url).toBe('http://127.0.0.1:8020/v1/audio/speech')
    expect(calls[0]!.body).toMatchObject({ input: 'Hello there.', voice: 'bf_emma', speed: 1.1, lang_code: 'b', response_format: 'wav' })
  })

  it('renders a reply as one track and serves it with ranges', async () => {
    api.store.setConfig({ speechVoice: 'bf_emma' })
    const calls = stubVoice(async () => new Response(new Uint8Array(wavOf(Buffer.alloc(2000, 5), 24000, 1, 16))))
    const first = await send('/api/speech/tracks', 'POST', { id: 'a1', text: 'Hello **there**. ' + 'And more. '.repeat(200) })
    expect(first.status).toBe(200)
    const started = await first.json() as { name: string; ready: boolean; total: number }
    expect(started.ready).toBe(false)
    expect(started.total).toBeGreaterThan(1)
    // Polled the same way the page polls: the same request, until it is ready.
    let ready: { ready: boolean; url?: string; seconds?: number; error?: string } = { ready: false }
    for (let i = 0; i < 100 && !ready.ready; i++) {
      ready = await (await send('/api/speech/tracks', 'POST', { id: 'a1', text: 'Hello **there**. ' + 'And more. '.repeat(200) })).json() as typeof ready
      if (ready.error) throw new Error(ready.error)
      if (!ready.ready) await new Promise((r) => setTimeout(r, 20))
    }
    expect(ready.ready).toBe(true)
    expect(ready.url).toBe(`/api/speech/tracks/${started.name}.wav`)
    expect(ready.seconds).toBeCloseTo((1000 * started.total) / 24000, 3)
    expect(calls[0]!.body).toMatchObject({ voice: 'bf_emma' })
    // The whole file, then a range of it.
    const whole = await get(ready.url!)
    expect(whole.status).toBe(200)
    expect(whole.headers.get('accept-ranges')).toBe('bytes')
    const size = 44 + 2000 * started.total
    expect((await whole.arrayBuffer()).byteLength).toBe(size)
    const part = await realFetch(`${base}${ready.url}`, { headers: { Range: 'bytes=44-143' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(`bytes 44-143/${size}`)
    expect((await part.arrayBuffer()).byteLength).toBe(100)
    const tail = await realFetch(`${base}${ready.url}`, { headers: { Range: 'bytes=-10' } })
    expect(tail.headers.get('content-range')).toBe(`bytes ${size - 10}-${size - 1}/${size}`)
    expect((await realFetch(`${base}${ready.url}`, { headers: { Range: `bytes=${size + 5}-` } })).status).toBe(416)
    expect((await get('/api/speech/tracks/../secret.wav')).status).toBe(404)
    expect((await get('/api/speech/tracks/nope-0123456789.wav')).status).toBe(404)
    expect((await send('/api/speech/tracks', 'POST', { id: 'a1', text: '  ' })).status).toBe(400)
    expect((await send('/api/speech/tracks', 'POST', { text: 'no id' })).status).toBe(400)
  })

  it('takes a voice from the request instead, for a preview, but only a real one', async () => {
    const calls = stubVoice()
    await send('/api/speech', 'POST', { text: 'Hi.', voice: 'am_michael' })
    await send('/api/speech', 'POST', { text: 'Hi.', voice: 'not-a-voice' })
    expect(calls.map((c) => c.body.voice)).toEqual(['am_michael', 'af_heart'])
  })

  it('refuses empty or oversized text without bothering the voice', async () => {
    const calls = stubVoice()
    expect((await send('/api/speech', 'POST', { text: '  ' })).status).toBe(400)
    expect((await send('/api/speech', 'POST', { text: 'x'.repeat(1501) })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  it("says the voice isn't running when the speech server can't be reached", async () => {
    stubVoice(() => Promise.reject(new TypeError('fetch failed')))
    const res = await send('/api/speech', 'POST', { text: 'Hello.' })
    expect(res.status).toBe(503)
    expect((await res.json() as { error: string }).error).toMatch(/isn't running/)
  })

  it('treats an answer with no audio as a failure, since the speech server says 200 regardless', async () => {
    stubVoice(async () => new Response(''))
    expect((await send('/api/speech', 'POST', { text: 'Hello.' })).status).toBe(502)
  })

  it('stores a chosen voice and speed, but not an unknown voice or a silly speed', async () => {
    await send('/api/config', 'PUT', { speechVoice: 'bm_george', speechSpeed: '1.2' })
    expect(api.store.getConfig()).toMatchObject({ speechVoice: 'bm_george', speechSpeed: '1.2' })
    await send('/api/config', 'PUT', { speechVoice: 'nobody', speechSpeed: '40' })
    expect(api.store.getConfig()).toMatchObject({ speechVoice: 'bm_george', speechSpeed: '1' })
  })
})

describe('files', () => {
  it('makes a spreadsheet from CSV and sends it as a download', async () => {
    const res = await send('/api/files', 'POST', { name: 'budget.xlsx', source: 'csv', text: 'Item,Cost\nRent,1200\n' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="budget.xlsx"')
    const bytes = Buffer.from(await res.arrayBuffer())
    expect(bytes.subarray(0, 2).toString()).toBe('PK')
  })

  it('refuses a format it can\'t make, or one made from the wrong kind of text', async () => {
    const exe = await send('/api/files', 'POST', { name: 'x.exe', source: 'markdown', text: 'hi' })
    expect(exe.status).toBe(400)
    expect(await exe.json()).toEqual({ error: "LM Chat can't make .exe files." })
    expect((await send('/api/files', 'POST', { name: 'x.xlsx', source: 'markdown', text: 'hi' })).status).toBe(400)
    expect((await send('/api/files', 'POST', { name: 'x.pdf', source: 'markdown', text: '  ' })).status).toBe(400)
  })
})

describe('branching and search', () => {
  it('starts a branch from an edited message, sending it with the original pictures, and leaves the source as it was', async () => {
    const src = api.store.getConversations().activeId!
    api.store.setMessages(src, [
      { id: 'u1', role: 'user', text: 'first', images: [{ id: 'img1', name: 'chart.png', mime: 'image/png', bytes: 10 }] },
      { id: 'a1', role: 'assistant', text: 'reply one' },
      { id: 'u2', role: 'user', text: 'second', images: [{ id: 'img2', name: 'sky.png', mime: 'image/png', bytes: 10 }] },
      { id: 'a2', role: 'assistant', text: 'reply two' },
    ])
    api.store.setConfig({ model: 'qwen' })
    let sentBody: Record<string, unknown> | null = null
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response('data: {"type":"chat.end","result":{}}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }))
    const res = await send(`/api/chats/${src}/branch`, 'POST', { messageId: 'u2', text: 'second, but different' })
    expect(res.status).toBe(202)
    const { id } = await res.json() as { id: string }
    await waitFor(() => expect(sentBody).not.toBeNull())
    const branch = api.store.get(id)!
    expect(branch.messages.map((m) => m.text)).toEqual(['first', 'reply one', 'second, but different'])
    expect(branch.messages[2]!.images).toEqual([{ id: 'img2', name: 'sky.png', mime: 'image/png', bytes: 10 }])
    expect(api.store.get(src)!.messages.map((m) => m.text)).toEqual(['first', 'reply one', 'second', 'reply two'])
  })

  it('a branch from an edited message sends the original text files again', async () => {
    const src = api.store.getConversations().activeId!
    const notes = { name: 'notes.md', text: 'ship Friday' }
    api.store.setMessages(src, [{ id: 'u1', role: 'user', text: '', files: [notes] }, { id: 'a1', role: 'assistant', text: 'ok' }])
    api.store.setConfig({ model: 'qwen' })
    let sentBody: Record<string, unknown> | null = null
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response('data: {"type":"chat.end","result":{}}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }))
    // Blank text is fine: the file alone is the message.
    const res = await send(`/api/chats/${src}/branch`, 'POST', { messageId: 'u1', text: '' })
    expect(res.status).toBe(202)
    const { id } = await res.json() as { id: string }
    await waitFor(() => expect(sentBody).not.toBeNull())
    expect(api.store.get(id)!.messages[0]!.files).toEqual([notes])
    expect(String(sentBody!.input)).toMatch(/^<file name="notes\.md">\nship Friday\n<\/file>/)
  })

  it('refuses to branch from a reply, or with nothing to send', async () => {
    const src = api.store.getConversations().activeId!
    api.store.setMessages(src, [{ id: 'u1', role: 'user', text: 'q' }, { id: 'a1', role: 'assistant', text: 'a' }])
    expect((await send(`/api/chats/${src}/branch`, 'POST', { messageId: 'a1', text: 'x' })).status).toBe(400)
    expect((await send(`/api/chats/${src}/branch`, 'POST', { messageId: 'u1', text: '  ' })).status).toBe(400)
  })

  it('searches every chat', async () => {
    const a = api.store.getConversations().activeId!
    api.store.setMessages(a, [{ id: 'u1', role: 'user', text: 'tell me about chiron' }])
    const body = await (await get('/api/search?q=chiron')).json() as { hits: { id: string; match: { excerpt: string } }[] }
    expect(body.hits).toHaveLength(1)
    expect(body.hits[0]).toMatchObject({ id: a, match: { excerpt: 'tell me about chiron' } })
    expect((await (await get('/api/search?q=')).json() as { hits: unknown[] }).hits).toEqual([])
  })
})

describe('conversations', () => {
  it('returns the store', async () => {
    const body = await (await get('/api/chats')).json() as ConversationStore
    expect(body.items).toHaveLength(1)
  })

  it('creates, renames and deletes', async () => {
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [{ id: 'm', role: 'user', text: 'seed' }])

    const created = await (await send('/api/chats', 'POST')).json() as { id: string }
    expect(api.store.getConversations().items).toHaveLength(2)

    await send(`/api/chats/${created.id}`, 'PATCH', { name: 'Renamed' })
    expect(api.store.get(created.id)!.name).toBe('Renamed')

    await send(`/api/chats/${created.id}`, 'DELETE')
    expect(api.store.getConversations().items).toHaveLength(1)
  })

  it('switches the active thread, answering and announcing in a few bytes', async () => {
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [{ id: 'm', role: 'user', text: 'x'.repeat(100_000) }])
    const created = await (await send('/api/chats', 'POST')).json() as { id: string }
    const sent: { type: string; payload: unknown }[] = []
    const spy = vi.spyOn(api.bus, 'send').mockImplementation((e) => { sent.push(e as never) })
    const res = await send(`/api/chats/${id}/active`, 'POST')
    spy.mockRestore()
    expect(api.store.getConversations().activeId).toBe(id)
    expect(created.id).not.toBe(id)
    expect((await res.text()).length).toBeLessThan(200)
    expect(sent).toEqual([{ type: 'active', payload: { activeId: id } }])
  })

  it('announces a deletion by id, not by resending every thread', async () => {
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [{ id: 'm', role: 'user', text: 'seed' }])
    const created = await (await send('/api/chats', 'POST')).json() as { id: string }
    const sent: { type: string; payload: unknown }[] = []
    const spy = vi.spyOn(api.bus, 'send').mockImplementation((e) => { sent.push(e as never) })
    await send(`/api/chats/${created.id}`, 'DELETE')
    spy.mockRestore()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: 'removed', payload: { conversationId: created.id } })
  })

  it('404s for an unknown conversation', async () => {
    expect((await send('/api/chats/nope', 'PATCH', { name: 'x' })).status).toBe(404)
  })
})

describe('memories', () => {
  const seed = (): void => {
    const db = new DatabaseSync(path.join(dir, 'memory.sqlite'))
    db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)')
    db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?)').run('a1', 'Favorite color is green', 1, 1)
    db.close()
  }

  it('lists nothing before anything was remembered', async () => {
    expect(await (await get('/api/memories')).json()).toEqual([])
  })

  it('lists, edits and deletes', async () => {
    seed()
    expect(((await (await get('/api/memories')).json()) as { text: string }[]).map((m) => m.text)).toEqual(['Favorite color is green'])
    const edited = await send('/api/memories/a1', 'PATCH', { text: 'Favorite color is blue' })
    expect(((await edited.json()) as { text: string }).text).toBe('Favorite color is blue')
    expect((await send('/api/memories/a1', 'PATCH', { text: '  ' })).status).toBe(400)
    expect((await send('/api/memories/a1', 'DELETE')).status).toBe(200)
    expect((await send('/api/memories/a1', 'DELETE')).status).toBe(404)
  })
})

describe('a new chat in a folder', () => {
  it('is filed there from the start, and an unknown folder just means unfiled', async () => {
    const folder = await (await send('/api/folders', 'POST', { name: 'Astrology' })).json() as { id: string }
    const created = await (await send('/api/chats', 'POST', { folderId: folder.id })).json() as { id: string; folderId: string | null }
    expect(created.folderId).toBe(folder.id)
    expect(api.store.get(created.id)!.folderId).toBe(folder.id)
    api.store.setMessages(created.id, [{ id: 'm', role: 'user', text: 'seed' }]) // so the next create is a new chat
    const stray = await (await send('/api/chats', 'POST', { folderId: 'nope' })).json() as { folderId: string | null }
    expect(stray.folderId).toBeNull()
  })
})

describe('retitling', () => {
  it('answers at once with how many chats it will name', async () => {
    const res = await send('/api/chats/retitle', 'POST')
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ candidates: 0 })
  })
})

describe('folders', () => {
  it('creates, lists, renames and deletes', async () => {
    const created = await send('/api/folders', 'POST', { name: 'Astrology' })
    expect(created.status).toBe(201)
    const folder = await created.json() as { id: string; name: string }
    expect((await (await get('/api/folders')).json() as { name: string }[]).map((f) => f.name)).toEqual(['Astrology'])

    const renamed = await send(`/api/folders/${folder.id}`, 'PATCH', { name: 'Astro' })
    expect((await renamed.json() as { name: string }).name).toBe('Astro')

    expect((await send(`/api/folders/${folder.id}`, 'DELETE')).status).toBe(200)
    expect(await (await get('/api/folders')).json()).toEqual([])
  })

  it('reports bad input and unknown ids the same way other resources do', async () => {
    expect((await send('/api/folders', 'POST', { name: '  ' })).status).toBe(400)
    expect((await send('/api/folders/nope', 'PATCH', { name: 'x' })).status).toBe(404)
    expect((await send('/api/folders/nope', 'DELETE')).status).toBe(404)
  })

  it("sets a folder's reasoning, and ignores the tool and memory fields folders no longer have", async () => {
    const folder = await (await send('/api/folders', 'POST', { name: 'Research' })).json() as { id: string }
    const patched = await send(`/api/folders/${folder.id}`, 'PATCH', { reasoning: 'off', mcpTools: 'mcp/tarot', memory: false })
    expect(await patched.json()).toMatchObject({ name: 'Research', reasoning: 'off', mcpTools: null, memory: null })
    expect((await send(`/api/folders/${folder.id}`, 'PATCH', { reasoning: 5 })).status).toBe(400)
    expect(await (await send(`/api/folders/${folder.id}`, 'PATCH', { name: 'Reading list' })).json()).toMatchObject({ name: 'Reading list', reasoning: 'off' })
  })

  it('undoes a delete: the folder as it was, with its chats filed back in', async () => {
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [{ id: 'u', role: 'user', text: 'keep me' }])
    const folder = await (await send('/api/folders', 'POST', { name: 'Tarot' })).json() as { id: string; createdAt: number }
    await send(`/api/folders/${folder.id}`, 'PATCH', { reasoning: 'off' })
    await send(`/api/chats/${id}`, 'PATCH', { folderId: folder.id })

    const removed = await (await send(`/api/folders/${folder.id}`, 'DELETE')).json() as { folder: Record<string, unknown>; chatIds: string[] }
    expect(removed.folder).toMatchObject({ id: folder.id, name: 'Tarot', reasoning: 'off' })
    expect(removed.chatIds).toEqual([id])
    expect(api.store.get(id)!.folderId).toBeNull()

    const restored = await send('/api/folders/restore', 'POST', { folder: removed.folder, chatIds: [...removed.chatIds, 'gone'] })
    expect(await restored.json()).toMatchObject({ id: folder.id, name: 'Tarot', reasoning: 'off', createdAt: folder.createdAt })
    expect(api.store.get(id)!.folderId).toBe(folder.id)
    // Pressed twice: still one folder.
    await send('/api/folders/restore', 'POST', { folder: removed.folder, chatIds: [] })
    expect(await (await get('/api/folders')).json()).toHaveLength(1)
    expect((await send('/api/folders/restore', 'POST', { folder: { name: 'no id' } })).status).toBe(400)
  })

  it('files a chat into a folder through the same PATCH the rest of a chat is edited with', async () => {
    const id = api.store.getConversations().activeId!
    const folder = await (await send('/api/folders', 'POST', { name: 'Astrology' })).json() as { id: string }
    await send(`/api/chats/${id}`, 'PATCH', { folderId: folder.id })
    expect(api.store.get(id)!.folderId).toBe(folder.id)
  })

  it('deletes several chats in one request, keeps each for Undo, and skips ids that are gone', async () => {
    const one = await (await send('/api/chats', 'POST', {})).json() as { id: string }
    api.store.setMessages(one.id, [{ id: 'u', role: 'user', text: 'first' }])
    const two = await (await send('/api/chats', 'POST', {})).json() as { id: string }
    api.store.setMessages(two.id, [{ id: 'u', role: 'user', text: 'second' }])
    const res = await send('/api/chats/delete', 'POST', { ids: [one.id, two.id, 'no-such-chat'] })
    expect(res.status).toBe(200)
    expect((await res.json() as { deleted: string[] }).deleted).toEqual([one.id, two.id])
    expect(api.store.get(one.id)).toBeUndefined()
    expect(api.store.get(two.id)).toBeUndefined()
    // Restorable from the server's own copy, messages and all.
    await send('/api/chats/restore', 'POST', { id: one.id, messagesOmitted: true })
    expect(api.store.get(one.id)!.messages[0]!.text).toBe('first')
    expect((await send('/api/chats/delete', 'POST', { ids: 'nope' })).status).toBe(400)
  })

  it('unfiles a chat when its folder is deleted, and the chat list reflects it without a reload', async () => {
    const id = api.store.getConversations().activeId!
    const folder = await (await send('/api/folders', 'POST', { name: 'Astrology' })).json() as { id: string }
    await send(`/api/chats/${id}`, 'PATCH', { folderId: folder.id })
    await send(`/api/folders/${folder.id}`, 'DELETE')
    const list = await (await get('/api/chats')).json() as ConversationStore
    expect(list.items.find((c) => c.id === id)!.folderId).toBeNull()
  })
})

describe('temporary chats', () => {
  const rawName = (id: string): string => {
    const db = new DatabaseSync(path.join(dir, 'lm-chat.sqlite'))
    try {
      return (db.prepare('SELECT name FROM conversations WHERE id = ?').get(id) as { name: string }).name
    } finally {
      db.close()
    }
  }

  it('turns on through the same PATCH the rest of a chat is edited with, and the live copy reflects it at once', async () => {
    const id = api.store.getConversations().activeId!
    const patched = await send(`/api/chats/${id}`, 'PATCH', { temporary: true })
    expect((await patched.json() as Conversation).temporary).toBe(true)
    expect(api.store.get(id)!.temporary).toBe(true)
  })

  it('keeps new messages off disk while on, and saves everything held in memory the moment it turns off', async () => {
    const id = api.store.getConversations().activeId!
    await send(`/api/chats/${id}`, 'PATCH', { temporary: true })
    api.store.setMessages(id, [{ id: 'm1', role: 'user', text: 'a throwaway question' }])
    expect(rawName(id)).toBe('') // never written -- the name would echo the question

    await send(`/api/chats/${id}`, 'PATCH', { temporary: false })
    expect(rawName(id)).toBe('a throwaway question')
  })

  it('throws away whatever was already saved for a chat the moment it turns on', async () => {
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [{ id: 'm1', role: 'user', text: 'a real, saved question' }])
    expect(rawName(id)).toBe('a real, saved question')

    await send(`/api/chats/${id}`, 'PATCH', { temporary: true })
    expect(rawName(id)).toBe('')
    // The live chat is untouched -- only what's on disk was thrown away.
    expect(api.store.get(id)!.messages.map((m) => m.text)).toEqual(['a real, saved question'])
  })
})

describe('loading chats on demand', () => {
  /** Two chats with history, the second one open. */
  const twoChats = async (): Promise<{ first: string; second: string }> => {
    const first = api.store.getConversations().activeId!
    api.store.setMessages(first, [{ id: 'a1', role: 'user', text: 'first chat' }, { id: 'a2', role: 'assistant', text: 'reply' }])
    const second = ((await (await send('/api/chats', 'POST')).json()) as { id: string }).id
    api.store.setMessages(second, [{ id: 'b1', role: 'user', text: 'second chat' }])
    return { first, second }
  }

  it('lists every chat, but sends messages only for the open one', async () => {
    const { first, second } = await twoChats()
    const body = await (await get('/api/chats')).json() as ConversationStore
    const open = body.items.find((c) => c.id === second)!
    const other = body.items.find((c) => c.id === first)!
    expect(open.messages.map((m) => m.text)).toEqual(['second chat'])
    expect(open.messagesOmitted).toBeUndefined()
    expect(other.messages).toEqual([])
    expect(other).toMatchObject({ messageCount: 2, messagesOmitted: true, name: 'first chat' })
  })

  it('sends the same outline to a client that connects for live updates', async () => {
    await twoChats()
    const res = await realFetch(`${base}/api/events`)
    const reader = res.body!.getReader()
    const { value } = await reader.read()
    await reader.cancel()
    const first = JSON.parse(new TextDecoder().decode(value).split('\n')[0]!.replace(/^data: /, '')) as { payload: ConversationStore }
    expect(first.payload.items.filter((c) => c.messagesOmitted)).toHaveLength(1)
  })

  it('sends one chat in full when asked', async () => {
    const { first } = await twoChats()
    const conv = await (await get(`/api/chats/${first}`)).json() as Conversation
    expect(conv.messages.map((m) => m.id)).toEqual(['a1', 'a2'])
    expect(conv.messageCount).toBe(2)
    expect((await get('/api/chats/nope')).status).toBe(404)
  })

  it('compresses a large chat for a client that accepts it', async () => {
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [{ id: 'm', role: 'assistant', text: 'long reply '.repeat(5000) }])
    const res = await realFetch(`${base}/api/chats/${id}`, { headers: { 'Accept-Encoding': 'gzip' } })
    expect(res.headers.get('content-encoding')).toBe('gzip')
    expect(((await res.json()) as Conversation).messages[0]!.text).toMatch(/^long reply/)
  })

  it('restores a deleted chat in full from its own copy, even from an outline', async () => {
    const { first } = await twoChats()
    const outline = ((await (await get('/api/chats')).json()) as ConversationStore).items.find((c) => c.id === first)!
    await send(`/api/chats/${first}`, 'DELETE')
    expect((await send('/api/chats/restore', 'POST', outline)).status).toBe(200)
    expect(api.store.get(first)!.messages.map((m) => m.id)).toEqual(['a1', 'a2'])
  })

  it('refuses to restore an outline it has no copy of, rather than restore it empty', async () => {
    const res = await send('/api/chats/restore', 'POST', { id: 'gone', name: 'x', messages: [], messagesOmitted: true })
    expect(res.status).toBe(409)
    expect(api.store.get('gone')).toBeUndefined()
  })
})

describe('turns', () => {
  it('accepts a turn and returns before it finishes', async () => {
    // A turn that never settles: the response must not wait on it.
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* pending */ })))
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    const res = await send(`/api/chats/${id}/turns`, 'POST', { text: 'hello' })
    expect(res.status).toBe(202)
    // The user's message is already recorded, so a client that reloads sees it.
    expect(api.store.get(id)!.messages.at(-1)!.text).toBe('hello')
  })

  it('rejects an empty turn', async () => {
    const id = api.store.getConversations().activeId!
    expect((await send(`/api/chats/${id}/turns`, 'POST', { text: '  ' })).status).toBe(400)
  })

  it('takes images with a turn, keeps them, and serves them back by id for good', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* pending */ })))
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9])
    const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`
    const res = await send(`/api/chats/${id}/turns`, 'POST', { text: '', images: [{ name: 'cat.png', mime: 'image/png', dataUrl }] })
    expect(res.status).toBe(202)
    const sent = api.store.get(id)!.messages.at(-1)!
    expect(sent.images![0]).toMatchObject({ name: 'cat.png', mime: 'image/png', bytes: 6 })
    const got = await get(`/api/images/${sent.images![0]!.id}`)
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('image/png')
    expect(got.headers.get('cache-control')).toContain('immutable')
    expect(Buffer.from(await got.arrayBuffer())).toEqual(bytes)
    expect((await get('/api/images/nope')).status).toBe(404)
  })

  it('refuses images of the wrong type, too many, or too large, before anything is kept', async () => {
    const id = api.store.getConversations().activeId!
    const png = 'data:image/png;base64,AAAA'
    const bad = async (images: unknown): Promise<string> =>
      ((await (await send(`/api/chats/${id}/turns`, 'POST', { text: 'x', images })).json()) as { error: string }).error
    expect(await bad([{ name: 'a.svg', mime: 'image/svg+xml', dataUrl: 'data:image/svg+xml;base64,AAAA' }])).toMatch(/not a supported type/)
    expect(await bad(Array(21).fill({ name: 'a.png', mime: 'image/png', dataUrl: png }))).toMatch(/at most 20/)
    expect(await bad([{ name: 'big.png', mime: 'image/png', dataUrl: `data:image/png;base64,${'A'.repeat(11 * 1024 * 1024)}` }])).toMatch(/larger than 8 MB/)
    expect(await bad('nope')).toMatch(/must be a list/)
    expect(api.store.get(id)!.messages).toHaveLength(0)
  })

  it('takes text files with a turn and keeps them on the message', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* pending */ })))
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    const res = await send(`/api/chats/${id}/turns`, 'POST', { text: '', files: [{ name: 'notes.md', text: '# Plan' }] })
    expect(res.status).toBe(202)
    expect(api.store.get(id)!.messages.at(-1)!.files).toEqual([{ name: 'notes.md', text: '# Plan' }])
  })

  it('refuses text files of the wrong shape, too many, or too long, before anything is kept', async () => {
    const id = api.store.getConversations().activeId!
    const bad = async (files: unknown): Promise<string> =>
      ((await (await send(`/api/chats/${id}/turns`, 'POST', { text: 'x', files })).json()) as { error: string }).error
    expect(await bad('nope')).toMatch(/must be a list/)
    expect(await bad([{ name: 'a.txt' }])).toMatch(/needs a name and text/)
    expect(await bad(Array(21).fill({ name: 'a.txt', text: 'x' }))).toMatch(/at most 20 files/)
    expect(await bad([{ name: 'a.txt', text: 'x'.repeat(200_001) }])).toMatch(/longer than/)
    expect(api.store.get(id)!.messages).toHaveLength(0)
  })

  it('takes a full set of images and text files in one request', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* pending */ })))
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    // Escaped as JSON, a quote is two bytes: the body limit must allow for it.
    const files = [{ name: 'a.txt', text: '"'.repeat(200_000) }, { name: 'b.txt', text: '"'.repeat(200_000) }]
    expect((await send(`/api/chats/${id}/turns`, 'POST', { text: 'x', files })).status).toBe(202)
  })

  it('saves a message\'s photos to the writing archive, once, and sets the chat\'s pen button', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* the transcription never finishes here */ })))
    const id = api.store.getConversations().activeId!
    const patched = await (await send(`/api/chats/${id}`, 'PATCH', { writing: true })).json() as { writing: boolean }
    expect(patched.writing).toBe(true)
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7])
    const img = api.store.saveImage(id, { name: 'page.png', mime: 'image/png', bytes })
    api.store.setMessages(id, [{ id: 'u1', role: 'user', text: '', images: [img] }, { id: 'u2', role: 'user', text: 'no photo' }])
    const save = async (messageId: string) => send('/api/writing/pages', 'POST', { chatId: id, messageId })
    const first = await (await save('u1')).json() as { pages: { id: number; added: boolean }[] }
    expect(first.pages).toEqual([expect.objectContaining({ id: 1, added: true })])
    const again = await (await save('u1')).json() as { pages: { id: number; added: boolean }[] }
    expect(again.pages).toEqual([expect.objectContaining({ id: 1, added: false })])
    const none = await save('u2')
    expect(none.status).toBe(400)
    expect((await none.json() as { error: string }).error).toMatch(/no photos/)
    // The page number is recorded on the photo, for the bubble and for later turns.
    expect(api.store.get(id)!.messages[0]!.images![0]!.page).toBe(1)
  })

  it('saves attached photos as pages before sending, then sends them by id with their pages', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* pending */ })))
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    const dataUrl = (n: number) => `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]).toString('base64')}`
    const res = await send('/api/writing/scans', 'POST', { chatId: id, images: [{ name: 'p1.png', mime: 'image/png', dataUrl: dataUrl(1) }, { name: 'p2.png', mime: 'image/png', dataUrl: dataUrl(2) }] })
    expect(res.status).toBe(200)
    const { saved } = await res.json() as { saved: { id: string; name: string; page: number }[] }
    expect(saved.map((s) => [s.name, s.page])).toEqual([['p1.png', 1], ['p2.png', 2]])
    // Nothing is sent until you send it.
    expect(api.store.get(id)!.messages).toHaveLength(0)
    // The page numbers come from the archive, not from what the client says.
    const turn = await send(`/api/chats/${id}/turns`, 'POST', { text: 'two pages', saved: saved.map((s) => ({ id: s.id, name: s.name, page: 99 })) })
    expect(turn.status).toBe(202)
    expect(api.store.get(id)!.messages.at(-1)!.images!.map((i) => i.page)).toEqual([1, 2])
    const gone = await send(`/api/chats/${id}/turns`, 'POST', { text: 'x', saved: [{ id: 'nope', name: 'x.png' }] })
    expect(gone.status).toBe(400)
    expect((await gone.json() as { error: string }).error).toMatch(/no longer here/)
    expect((await send('/api/writing/scans', 'POST', { chatId: id, images: [] })).status).toBe(400)
  })

  it('reports what a restart would cut off', async () => {
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [
      { id: 'u1', role: 'user', text: 'what is the tallest mountain?' },
      { id: 'a1', role: 'assistant', text: 'Everest.' },
    ])
    expect(await (await send('/api/busy', 'GET')).json()).toEqual({ replies: 0, background: 0 })
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(() => { calls++; return new Promise(() => { /* the model is slow */ }) }))
    void api.engine.title(id)
    await vi.waitFor(() => expect(calls).toBe(1))
    expect(await (await send('/api/busy', 'GET')).json()).toEqual({ replies: 0, background: 1 })
  })

  it('refuses a second turn while one is in flight', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* pending */ })))
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    await send(`/api/chats/${id}/turns`, 'POST', { text: 'one' })
    await vi.waitFor(() => expect(api.engine.isRunning(id)).toBe(true))
    expect((await send(`/api/chats/${id}/turns`, 'POST', { text: 'two' })).status).toBe(409)
  })

  it('compacts on request, and refuses while a reply is in flight or with nothing to fold', async () => {
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    expect((await send(`/api/chats/${id}/compact`, 'POST')).status).toBe(400)
    api.store.setMessages(id, [{ id: 'u1', role: 'user', text: 'hello' }, { id: 'a1', role: 'assistant', text: 'hi there' }])
    // The first call writes the model's summary, the second the reader's recap.
    const answers = ['- greeted', 'You said hello and were greeted back.']
    const stream = (text: string) => new ReadableStream({ start(c) { for (const f of [`data: {"type":"message.delta","content":${JSON.stringify(text)}}\n\n`, 'data: {"type":"chat.end","result":{}}\n\n']) c.enqueue(new TextEncoder().encode(f)); c.close() } })
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(
      // Only the chat calls get an answer; the capability lookup gets a plain 404 and falls back.
      String(url).endsWith('/api/v1/chat') ? new Response(stream(answers.shift()!), { status: 200 }) : new Response('{}', { status: 404 }),
    )))
    const res = await send(`/api/chats/${id}/compact`, 'POST')
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean; summary: { text: string; through: string }; folded: number; recap: string }
    expect(body.summary).toEqual({ text: '- greeted', through: 'a1' })
    expect(body.folded).toBe(2)
    expect(body.recap).toBe('You said hello and were greeted back.')
    expect(api.store.get(id)!.recap).toBe('You said hello and were greeted back.')
    expect(api.store.get(id)!.messages).toHaveLength(2)
    // Folded on the server, where every device sees it; and it survives a reopen.
    expect(api.store.get(id)!.folded).toBe(true)
    expect((await (await get('/api/chats')).json() as { items: { id: string; folded?: boolean }[] }).items.find((c) => c.id === id)?.folded).toBe(true)
  })

  it('backfills recaps for chats that have a summary but none yet', async () => {
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [{ id: 'u1', role: 'user', text: 'hello' }, { id: 'a1', role: 'assistant', text: 'hi' }])
    api.store.patch(id, { summary: { text: '- greeted', through: 'a1' } }, { touch: false })
    const stream = (text: string) => new ReadableStream({ start(c) { for (const f of [`data: {"type":"message.delta","content":${JSON.stringify(text)}}\n\n`, 'data: {"type":"chat.end","result":{}}\n\n']) c.enqueue(new TextEncoder().encode(f)); c.close() } })
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(String(url).endsWith('/api/v1/chat') ? new Response(stream('You were greeted.'), { status: 200 }) : new Response('{}', { status: 404 }))))
    const res = await send('/api/chats/recap', 'POST')
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ candidates: 1 })
    await vi.waitFor(() => expect(api.store.get(id)!.recap).toBe('You were greeted.'))
    // Done once: a second run finds nothing to do.
    expect(await (await send('/api/chats/recap', 'POST')).json()).toEqual({ candidates: 0 })
  })

  it('retries the last message, replacing what followed it', async () => {
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    api.store.setMessages(id, [{ id: 'u1', role: 'user', text: 'hello' }, { id: 'e1', role: 'error', text: 'The reply was cut short' }])
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* pending */ })))
    const res = await send(`/api/chats/${id}/retry`, 'POST')
    expect(res.status).toBe(202)
    await vi.waitFor(() => expect(api.store.get(id)!.messages.map((m) => m.id)).toEqual(['u1']))
  })

  it('has nothing to retry before a message was sent, and refuses while one is in flight', async () => {
    api.store.setConfig({ model: 'qwen' })
    const id = api.store.getConversations().activeId!
    expect((await send(`/api/chats/${id}/retry`, 'POST')).status).toBe(400)
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => { /* pending */ })))
    await send(`/api/chats/${id}/turns`, 'POST', { text: 'one' })
    await vi.waitFor(() => expect(api.engine.isRunning(id)).toBe(true))
    expect((await send(`/api/chats/${id}/retry`, 'POST')).status).toBe(409)
  })

  it('reports whether a stop had anything to stop', async () => {
    const id = api.store.getConversations().activeId!
    const body = await (await send(`/api/chats/${id}/stop`, 'POST')).json() as { stopped: boolean }
    expect(body.stopped).toBe(false)
  })
})

describe('models', () => {
  it("proxies LM Studio's own model list using the server token: every LLM, loaded ones first", async () => {
    const f = vi.fn(() => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve({ models: [
        { type: 'llm', key: 'zeta', loaded_instances: [] },
        { type: 'embedding', key: 'nomic', loaded_instances: [] },
        { type: 'llm', key: 'qwen', loaded_instances: [{ id: 'qwen:1' }] },
        { type: 'llm', key: 'alpha', loaded_instances: [] },
      ] }),
      text: () => Promise.resolve(''),
    }))
    vi.stubGlobal('fetch', f)
    api.store.setConfig({ apiToken: 'sk-lm-TOKEN' })
    const body = await (await get('/api/models')).json() as { ok: boolean; models: string[]; loaded: string[] }
    expect(body).toMatchObject({ ok: true, models: ['qwen', 'alpha', 'zeta'], loaded: ['qwen'] })
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/api\/v1\/models$/)
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-lm-TOKEN')
  })

  it('reports an auth failure as data, not an exception', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: false, status: 401,
      text: () => Promise.resolve(JSON.stringify({ error: { message: 'Invalid token' } })),
    })))
    const body = await (await get('/api/models')).json() as { ok: boolean; error: string }
    expect(body.ok).toBe(false)
    expect(body.error).toMatch(/Invalid token/)
  })
})

describe('loading the model when it is picked', () => {
  /** LM Studio with nothing loaded; every load succeeds. */
  function lmStudio() {
    const f = vi.fn((url: string, _init?: RequestInit) => Promise.resolve(new Response(
      JSON.stringify(url.endsWith('/load') ? { status: 'loaded' } : { models: [{ type: 'llm', key: 'gemma', loaded_instances: [] }] }),
      { status: 200 },
    )))
    vi.stubGlobal('fetch', f)
    return { loads: () => f.mock.calls.filter(([url]) => url.endsWith('/api/v1/models/load')) }
  }

  /** Every frame the events stream sends, as it arrives. */
  async function listen(): Promise<{ frames: { type: string; payload: unknown }[]; close: () => Promise<void> }> {
    const res = await realFetch(`${base}/api/events`)
    const reader = res.body!.getReader()
    const frames: { type: string; payload: unknown }[] = []
    let open = true
    void (async () => {
      const dec = new TextDecoder()
      while (open) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }))
        if (done) break
        for (const line of dec.decode(value).split('\n')) if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)))
      }
    })()
    return { frames, close: async () => { open = false; await reader.cancel() } }
  }

  it('starts loading a newly picked model and tells every client how it goes', async () => {
    const { loads } = lmStudio()
    const events = await listen()
    try {
      await send('/api/config', 'PUT', { model: 'gemma' })
      await waitFor(() => expect(events.frames.filter((f) => f.type === 'model').map((f) => (f.payload as { state: string }).state))
        .toEqual(['loading', 'ready']))
      expect(loads()).toHaveLength(1)
      expect(JSON.parse(String(loads()[0]![1]!.body))).toEqual({ model: 'gemma' })
    } finally { await events.close() }
    // A client connecting afterwards learns the outcome with its first frames.
    const later = await listen()
    try {
      await waitFor(() => expect(later.frames.find((f) => f.type === 'model')?.payload).toMatchObject({ model: 'gemma', state: 'ready' }))
    } finally { await later.close() }
  })

  it('loads nothing when the model stays the same, or only the background model changes', async () => {
    const { loads } = lmStudio()
    api.store.setConfig({ model: 'gemma' })
    await send('/api/config', 'PUT', { model: 'gemma', systemPrompt: 'hi' })
    await send('/api/config', 'PUT', { backgroundModel: 'tiny' })
    await new Promise((r) => setTimeout(r, 50))
    expect(loads()).toHaveLength(0)
  })

  it('loads the current model again on request, for Retry', async () => {
    const { loads } = lmStudio()
    expect((await send('/api/model/load', 'POST')).status).toBe(400)
    api.store.setConfig({ model: 'gemma' })
    expect((await send('/api/model/load', 'POST')).status).toBe(202)
    await waitFor(() => expect(loads()).toHaveLength(1))
  })
})

describe('events', () => {
  it('sends current state immediately on connect', async () => {
    const res = await realFetch(`${base}/api/events`)
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/)
    const reader = res.body!.getReader()
    const { value } = await reader.read()
    const text = new TextDecoder().decode(value)
    expect(text).toMatch(/"type":"conversations"/)
    await reader.cancel()
  })
})

describe('cross-origin protection', () => {
  const sendFrom = (p: string, method: string, origin: string, body?: unknown) =>
    realFetch(`${base}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  it('refuses a write from another site', async () => {
    const res = await sendFrom('/api/config', 'PUT', 'https://evil.example', { model: 'x' })
    expect(res.status).toBe(403)
  })

  it('allows a write from its own page', async () => {
    const host = new URL(base).host
    const res = await sendFrom('/api/config', 'PUT', `http://${host}`, { model: 'qwen' })
    expect(res.status).toBe(200)
  })

  it('allows reads from anywhere', async () => {
    const res = await sendFrom('/api/config', 'GET', 'https://evil.example')
    expect(res.status).toBe(200)
  })
})

describe('routing', () => {
  it('leaves non-api paths to the app', async () => {
    const res = await get('/index.html')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('not api')
  })

  it('404s an unknown api path', async () => {
    expect((await get('/api/nope')).status).toBe(404)
  })
})

describe('health', () => {
  it('reports the process, its data file, what is busy, and whether the model server and the memory file answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"models":[]}', { status: 200 })))
    const h = await (await get('/api/health')).json() as Record<string, unknown>
    expect(h).toMatchObject({ ok: true, app: 'lm-chat', busy: { replies: 0, background: 0 }, deps: { model: 'ok', memory: 'ok' }, errors: [] })
    expect(h.data).toMatchObject({ file: 'lm-chat.sqlite' })
    expect(typeof h.version).toBe('string')
  })

  it('answers a 500 when the report itself fails', async () => {
    vi.spyOn(HealthCheck.prototype, 'report').mockRejectedValueOnce(new Error('boom'))
    const res = await get('/api/health')
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'boom' })
  })
})
