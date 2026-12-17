import fs from 'node:fs'
import path from 'node:path'
import { Corpus, CorpusError, defaultPath, type Page } from 'writing-mcp/corpus'
import { TRANSCRIBE_PROMPT } from 'writing-mcp/prompt'
import { cheapestReasoning, manifestCapability, type ReasoningCapability } from './capabilities.ts'
import { describeHttpError, lmStudioFetch } from './lm-studio.ts'
import type { Slots } from './slots.ts'
import { sseEvents } from './stream.ts'
import type { Store } from './store.ts'
import type { ServerConfig } from '../src/types.ts'

/**
 * The writing archive's side in lm-chat: pages saved from a chat's photos,
 * and their transcription by a vision model.
 *
 * The archive itself belongs to the writing MCP server (~/Code/writing-mcp),
 * which LM Studio runs and the model reads, searches and corrects pages
 * through. Transcribing happens here instead because a tool call can't: LM
 * Studio stops one after 60 seconds, a vision model can take longer over a
 * full page, and only lm-chat holds the photos. Pages wait in the archive
 * as 'queued'; this takes them one at a time, so `retry_transcription` (which
 * only re-queues) and a page saved here go the same way.
 */

/** How often the queue is checked for pages queued from elsewhere (retry_transcription). */
const POLL_MS = 10_000

export interface WritingHost {
  store: Store
  slots: Slots
  capabilities: (config: ServerConfig) => Promise<ReasoningCapability | null>
}

export interface SavedPage { id: number; added: boolean; requeued: boolean; status: Page['status'] }

const MIME_BY_EXT: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }

export class WritingArchive {
  private corpus: Corpus | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private draining: Promise<void> | null = null
  private stopped = new AbortController()
  private started = false

  constructor(private host: WritingHost, readonly dbPath: string = defaultPath()) {}

  /**
   * Opened on first use, or at start when the file is already there: an
   * archive nobody has saved a page to yet stays uncreated.
   */
  private open(): Corpus {
    this.corpus ??= new Corpus(this.dbPath)
    return this.corpus
  }

  /** Begin checking the queue; pages left mid-transcription by a restart go back in it. */
  start(): void {
    // Once per process: a dev-server reload calls this again, mid-transcription perhaps.
    if (this.started) return
    this.started = true
    if (fs.existsSync(this.dbPath)) {
      const n = this.open().resetTranscribing()
      if (n) console.log(`[writing] ${n} page(s) left mid-transcription are queued again`)
    }
    this.timer ??= setInterval(() => { if (this.corpus) void this.drain() }, POLL_MS)
    // Never what keeps the process (or a test run) alive.
    this.timer.unref?.()
    if (this.corpus) void this.drain()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.stopped.abort()
    this.corpus?.close()
    this.corpus = null
  }

  /** Keep a message's images as pages, queued for transcription. The same photo saved again is the page it already is. */
  save(imageIds: string[]): SavedPage[] {
    const corpus = this.open()
    const saved = imageIds.map((id): SavedPage => {
      const image = this.host.store.readImage(id)
      if (!image) throw new CorpusError('That image is no longer on this computer.')
      const { page, added, requeued } = corpus.addScan(image.bytes, { sourceImage: id })
      return { id: page.id, added, requeued, status: page.status }
    })
    void this.drain()
    return saved
  }

  /** Transcribe queued pages until there are none; one run at a time. */
  drain(): Promise<void> {
    this.draining ??= (async () => {
      try {
        const corpus = this.open()
        for (let page = corpus.claimQueued(); page; page = corpus.claimQueued()) {
          if (this.stopped.signal.aborted) return
          await this.transcribe(corpus, page)
        }
      } finally {
        this.draining = null
      }
    })()
    return this.draining
  }

  private async transcribe(corpus: Corpus, page: Page): Promise<void> {
    const config = this.host.store.getConfig()
    const model = config.transcriptionModel.trim() || config.model
    if (!model) {
      corpus.markFailed(page.id, 'No model is chosen in LM Chat Settings.')
      return
    }
    let release: (() => void) | undefined
    try {
      // A slot no reply is waiting for: a page can wait, a person shouldn't.
      release = await this.host.slots.acquire('background', this.stopped.signal)
      const ext = path.extname(page.scan).slice(1)
      const bytes = fs.readFileSync(corpus.scanPath(page))
      const body: Record<string, unknown> = {
        model,
        input: [
          { type: 'text', content: TRANSCRIBE_PROMPT },
          { type: 'image', data_url: `data:${MIME_BY_EXT[ext] ?? 'image/jpeg'};base64,${bytes.toString('base64')}` },
        ],
        stream: true,
      }
      // Reading a page needs no reasoning; where the model allows it, none.
      const reasoning = cheapestReasoning((await this.host.capabilities({ ...config, model })) ?? manifestCapability(model))
      if (reasoning) body.reasoning = reasoning
      const text = await this.stream(config, body)
      if (!text.trim()) throw new Error('The model returned no text.')
      corpus.setTranscript(page.id, text, model)
      console.log(`[writing] page ${page.id} transcribed by ${model} (${text.length} characters)`)
    } catch (err) {
      if (this.stopped.signal.aborted) return
      const reason = (err as Error).message || 'unknown error'
      console.log(`[writing] page ${page.id} failed: ${reason}`)
      try { corpus.markFailed(page.id, reason) } catch { /* the archive closed under us */ }
    } finally {
      release?.()
    }
  }

  /**
   * The reply's text. No overall time limit, since a big page on a slow model
   * takes what it takes; it gives up only after Settings' "give up after" of
   * silence, as a chat reply does.
   */
  private async stream(config: ServerConfig, body: Record<string, unknown>): Promise<string> {
    const stallMs = (Number.parseInt(config.stallSeconds, 10) || 0) * 1000
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    this.stopped.signal.addEventListener('abort', abort)
    let stall: ReturnType<typeof setTimeout> | undefined
    const arm = (): void => {
      if (!stallMs) return
      clearTimeout(stall)
      stall = setTimeout(() => controller.abort(new Error(`No reply from the model for ${stallMs / 1000} seconds.`)), stallMs)
    }
    try {
      arm()
      const res = await lmStudioFetch(config, '/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!res.ok || !res.body) throw new Error(await describeHttpError(res))
      let text = ''
      for await (const evt of sseEvents(res.body, arm)) {
        if (evt.type === 'message.delta') text += evt.content || ''
        if (evt.type === 'error') throw new Error(evt.error?.message || 'LM Studio reported an error')
      }
      return text
    } catch (err) {
      // An abort's own reason (the stall) says more than "This operation was aborted".
      if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason
      throw err
    } finally {
      clearTimeout(stall)
      this.stopped.signal.removeEventListener('abort', abort)
    }
  }
}
