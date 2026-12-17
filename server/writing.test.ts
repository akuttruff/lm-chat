import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Corpus } from 'writing-mcp/corpus'
import { TRANSCRIBE_PROMPT } from 'writing-mcp/prompt'
import { Store } from './store.ts'
import { Slots } from './slots.ts'
import { WritingArchive } from './writing.ts'

let dir: string
let store: Store
let slots: Slots
let archive: WritingArchive
let dbPath: string
const png = (n: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n])

/** A fetch stand-in that streams the given text as one reply. */
function replies(text: string) {
  const frames = [
    `data: ${JSON.stringify({ type: 'message.delta', content: text })}\n\n`,
    `data: ${JSON.stringify({ type: 'chat.end', result: {} })}\n\n`,
  ]
  return vi.fn(() => Promise.resolve(new Response(frames.join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })))
}

/** An image saved with a chat's message, as a sent photo is. */
function photo(n: number): string {
  const conv = store.getConversations().activeId!
  return store.saveImage(conv, { name: `page${n}.png`, mime: 'image/png', bytes: png(n) }).id
}

const pages = () => { const c = new Corpus(dbPath); try { return c.list() } finally { c.close() } }

beforeEach(() => {
  vi.unstubAllGlobals()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-chat-writing-'))
  store = new Store({ dir })
  store.setConfig({ model: 'qwen-vl' })
  slots = new Slots(() => 1)
  dbPath = path.join(dir, 'writing', 'writing.sqlite')
  archive = new WritingArchive({ store, slots, capabilities: () => Promise.resolve(null) }, dbPath)
})

afterEach(() => {
  archive.stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('saving and transcribing pages', () => {
  it('saves a photo as a page and transcribes it with the prompt and the image', async () => {
    const f = replies('It was the third winter.\n')
    vi.stubGlobal('fetch', f)
    const saved = archive.save([photo(1)])
    expect(saved).toEqual([{ id: 1, added: true, requeued: false, status: 'queued' }])
    await archive.drain()
    const page = pages()[0]!
    expect(page).toMatchObject({ status: 'unreviewed', transcript: 'It was the third winter.', model: 'qwen-vl' })
    const init = (f.mock.calls[0] as unknown[])[1] as RequestInit
    const body = JSON.parse(String(init.body)) as { model: string; input: { type: string; content?: string; data_url?: string }[] }
    expect(body.model).toBe('qwen-vl')
    expect(body.input[0]).toEqual({ type: 'text', content: TRANSCRIBE_PROMPT })
    expect(body.input[1]!.data_url).toBe(`data:image/png;base64,${png(1).toString('base64')}`)
  })

  it('uses the transcription model from Settings when one is set', async () => {
    store.setConfig({ transcriptionModel: 'gemma-vision' })
    const f = replies('text')
    vi.stubGlobal('fetch', f)
    archive.save([photo(1)])
    await archive.drain()
    expect(pages()[0]!.model).toBe('gemma-vision')
  })

  it('the same photo saved again is the page it already is', async () => {
    vi.stubGlobal('fetch', replies('text'))
    const id = photo(1)
    archive.save([id])
    await archive.drain()
    expect(archive.save([id])).toEqual([{ id: 1, added: false, requeued: false, status: 'unreviewed' }])
    expect(pages()).toHaveLength(1)
  })

  it('marks a page failed, with the reason, when the model can\'t read it', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { message: 'Model does not support images' } }), { status: 400 }))))
    archive.save([photo(1)])
    await archive.drain()
    const page = pages()[0]!
    expect(page.status).toBe('failed')
    expect(page.error).toMatch(/does not support images/)
  })

  it('marks a page failed when no model is chosen', async () => {
    store.setConfig({ model: '' })
    archive.save([photo(1)])
    await archive.drain()
    expect(pages()[0]).toMatchObject({ status: 'failed', error: 'No model is chosen in LM Chat Settings.' })
  })

  it('waits for a slot no reply needs', async () => {
    vi.stubGlobal('fetch', replies('text'))
    const release = await slots.acquire('turn')
    archive.save([photo(1)])
    await new Promise((r) => setTimeout(r, 20))
    expect(pages()[0]!.status).toBe('transcribing')
    release()
    await archive.drain()
    expect(pages()[0]!.status).toBe('unreviewed')
  })

  it('refuses an image that is no longer on this computer', () => {
    expect(() => archive.save(['gone'])).toThrow(/no longer on this computer/)
  })
})

describe('starting up', () => {
  it('queues again a page a restart left mid-transcription, and transcribes it', async () => {
    const c = new Corpus(dbPath)
    c.addScan(png(1))
    c.claimQueued()
    c.close()
    vi.stubGlobal('fetch', replies('text'))
    archive.start()
    await archive.drain()
    expect(pages()[0]!.status).toBe('unreviewed')
  })

  it('leaves an archive no one has saved to uncreated', () => {
    archive.start()
    expect(fs.existsSync(dbPath)).toBe(false)
  })
})
