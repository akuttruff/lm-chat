import type { Bus } from './bus.ts'
import type { Store } from './store.ts'
import { newId } from './store.ts'
import { reasoningCapability } from './capabilities.ts'
import { describeHttpError, lmStudioBase, lmStudioFetch } from './lm-studio.ts'
import type { ReasoningCapability } from './capabilities.ts'
import { Slots, parallelLimit } from './slots.ts'
import { Memories } from './memory.ts'
import { requestFor } from './request.ts'
import { BackgroundJobs } from './background.ts'
import { TailPublisher, replyStats, sseEvents } from './stream.ts'
import { continuationInput, leakedToolCalls, mergeStats, toolResultText, visibleText } from './leaked-tools.ts'
import type { ToolRunner } from './plugin-tools.ts'
import { pluginsFor, yourLinks, type Integration } from './tool-policy.ts'
import { AUTO_LOADED } from './memory.ts'
import { Transcript, formatToolOutput, toolArgs, type ReplyMeta } from './transcript.ts'
import { metaOf } from '../src/types.ts'
export { formatToolOutput, toolArgs }
import type { ImageUpload, Message, MessageFile, MessageImage, ModelLoadState, ReplyStats, ServerConfig } from '../src/types.ts'

/**
 * Runs a turn against LM Studio, server-side.
 *
 * The browser used to do this. That meant a locked screen, a backgrounded tab
 * or a reload killed the generation outright -- LM Studio would log "Client
 * disconnected" and throw the work away. Here the turn outlives any client.
 */

/**
 * Decode an upload from the browser. The browser sends a base64 data URL
 * (what a canvas gives it); the data dir wants bytes. Checked here rather
 * than trusted: the API accepts the shape, this is what makes it an image.
 */
export function decodeUpload(u: ImageUpload): { name: string; mime: string; bytes: Buffer } {
  const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/i.exec(u.dataUrl)
  if (!m) throw new Error('an image must be a base64 data URL')
  if (m[1]!.toLowerCase() !== u.mime) throw new Error('an image\'s type must match its data')
  return { name: u.name, mime: u.mime, bytes: Buffer.from(m[2]!, 'base64') }
}


/** How many rounds of tools-as-text a reply may run before the engine stops running them. */
const MAX_TOOL_ROUNDS = 4

interface TurnState {
  controller: AbortController
  stalled: boolean
}

/** What a turn needs of the ModelLoader (model-load.ts): the load it should wait for. */
export interface LoadsInFlight {
  inFlight: (model: string) => Promise<ModelLoadState> | undefined
}

/** Resolves true once `load` settles, or false when the turn is stopped first. */
function loadedOrStopped(load: Promise<unknown>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const stop = (): void => resolve(false)
    signal.addEventListener('abort', stop, { once: true })
    void load.finally(() => { signal.removeEventListener('abort', stop); resolve(true) })
  })
}

function lastUserIndex(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === 'user') return i
  return -1
}

/**
 * Which turns and compactions are in flight. Held apart from the Engine so a
 * dev-server restart, which builds a new Engine from fresh code, still knows
 * about requests the old one started -- otherwise the "already in flight"
 * guard resets and a retry queues a duplicate behind the original.
 */
export interface EngineState {
  running: Map<string, TurnState>
  compacting: Set<string>
  /** Chats a title is being written for right now. */
  titling?: Set<string>
  /** The latest in-progress status per chat, for clients that connect mid-reply. */
  statuses: Map<string, StatusPayload>
  /** Created by the first Engine, which knows where the limit is configured. */
  slots?: Slots
}

export interface StatusPayload {
  conversationId: string
  state: string
  text: string
  startedAt: number | null
}

export function newEngineState(): EngineState {
  return { running: new Map(), compacting: new Set(), statuses: new Map() }
}

export class Engine {
  private running: Map<string, TurnState>
  private statuses: Map<string, StatusPayload>
  /** Each thread's messages as last sent in a tail, one JSON print per message, so the next tail can skip what has not changed. */
  private sent = new Map<string, string[]>()
  readonly slots: Slots
  private background: BackgroundJobs

  constructor(
    private store: Store,
    private bus: Bus,
    /** How to learn what a model accepts; injectable so tests needn't stub LM Studio twice. */
    private capabilities: (config: ServerConfig) => Promise<ReasoningCapability | null> = reasoningCapability,
    state: EngineState = newEngineState(),
    /** The shared memory pool, read into the prompt for chats with memory on. */
    private memories: Memories = new Memories(),
    /** Models being loaded since they were picked in Settings; none in tests that don't say. */
    private loads: LoadsInFlight = { inFlight: () => undefined },
    /** Runs a tool call the model wrote as text and LM Studio did not run; without it such a call is only hidden. */
    private runTool?: ToolRunner,
  ) {
    this.running = state.running
    // ??= : state kept from before a code change may predate a field.
    const titling = state.titling ??= new Set()
    this.statuses = state.statuses ??= new Map()
    this.slots = state.slots ??= new Slots(() => parallelLimit(this.store.getConfig().parallel))
    this.background = new BackgroundJobs(
      {
        store: this.store,
        bus: this.bus,
        slots: this.slots,
        capabilities: (config) => this.capabilities(config),
        publishTail: (conversationId, base) => this.publishTail(conversationId, base),
      },
      state.compacting,
      titling,
    )
  }

  /**
   * Work going on after replies are released: summaries, titles and
   * recaps. A restart cuts these off silently, so the deploy script waits
   * for zero.
   */
  backgroundJobs(): number {
    return this.background.count()
  }

  // The background jobs themselves live in background.ts; see each there.
  recapAll(opts?: { all?: boolean }): { candidates: number } { return this.background.recapAll(opts) }
  retitleAll(): { candidates: number } { return this.background.retitleAll() }
  title(conversationId: string, opts?: { manual?: boolean }): Promise<boolean> { return this.background.title(conversationId, opts) }
  recap(conversationId: string): Promise<string | null> { return this.background.recap(conversationId) }
  compact(conversationId: string, opts?: { force?: boolean }): Promise<boolean> { return this.background.compact(conversationId, opts) }

  /** Every chat currently waiting on or receiving a reply. */
  activeStatuses(): StatusPayload[] {
    return [...this.statuses.values()]
  }

  isRunning(conversationId: string): boolean {
    return this.running.has(conversationId)
  }

  stop(conversationId: string): boolean {
    const turn = this.running.get(conversationId)
    if (!turn) return false
    turn.controller.abort(new DOMException('stopped', 'AbortError'))
    return true
  }

  private publish(conversationId: string, state: string, text: string, startedAt: number | null): void {
    const payload = { conversationId, state, text, startedAt }
    if (state === 'pending') this.statuses.set(conversationId, payload)
    else this.statuses.delete(conversationId)
    this.bus.send({ type: 'status', payload })
  }

  /**
   * Send the part of a thread a turn has changed: its messages from `base`
   * on, less any at the front that clients already hold as they are. While
   * a reply streams, that leaves the reply alone: the prompt, the tool
   * results and the reasoning before it went out once and stay as sent, and
   * resending a chart's output several times a second over the tunnel was
   * most of what a phone downloaded during a turn.
   */
  private publishTail(conversationId: string, base: number): void {
    const conv = this.store.get(conversationId)
    if (!conv) return
    const sent = this.sent.get(conversationId) ?? []
    const prints = conv.messages.map((m, i) => (i < base ? sent[i] ?? '' : JSON.stringify(m)))
    let from = base
    while (from < prints.length && from < sent.length && prints[from] === sent[from]) from++
    this.sent.set(conversationId, prints)
    this.bus.send({
      type: 'tail',
      payload: { conversationId, base: from, messages: conv.messages.slice(from), meta: metaOf(conv) },
    })
  }

  /** Send clients a thread whose messages changed outside a turn (pages recorded on its photos, say). */
  refreshThread(conversationId: string): void {
    this.publishTail(conversationId, 0)
  }

  /** Generate the reply to the last message you sent again, discarding what followed it. */
  async retryTurn(conversationId: string): Promise<void> {
    const conv = this.store.get(conversationId)
    if (!conv) throw new Error('no such conversation')
    const last = lastUserIndex(conv.messages)
    if (last === -1) throw new Error('nothing to retry')
    return this.runTurn(conversationId, conv.messages[last]!.text ?? '', { retry: true })
  }

  /**
   * Append the user's message and generate a reply. Resolves when the turn
   * finishes; callers may ignore the promise, since progress is published on
   * the bus and persisted as it goes.
   */
  async runTurn(
    conversationId: string,
    text: string,
    { retry = false, images = [], attachments = [], files = [] }: {
      retry?: boolean; images?: ImageUpload[]; files?: MessageFile[]
      /** Images already stored: a branch's originals, or photos saved to the writing archive before sending. */
      attachments?: MessageImage[]
    } = {},
  ): Promise<void> {
    const conv = this.store.get(conversationId)
    if (!conv) throw new Error('no such conversation')
    if (this.running.has(conversationId)) throw new Error('a reply is already in flight')
    // Decoded before the turn is claimed: a bad upload is this call's error, not a stuck chat.
    const uploads = images.map(decodeUpload)
    // Claimed before the first await, so a second send can't slip in meanwhile.
    const controller = new AbortController()
    const turn: TurnState = { controller, stalled: false }
    this.running.set(conversationId, turn)
    try {
      await this.runClaimed(conversationId, text, { retry, uploads, attachments, files }, turn)
    } catch (err) {
      // Anything that threw before the turn's own handling took over (a
      // full disk, a locked memory database) must not leave the chat
      // claimed, or every later send is refused as "already in flight".
      if (this.running.get(conversationId) === turn) {
        this.running.delete(conversationId)
        this.publish(conversationId, '', 'failed', null)
      }
      throw err
    }
  }

  private async runClaimed(
    conversationId: string,
    text: string,
    { retry, uploads, attachments, files }: {
      retry: boolean; uploads: ReturnType<typeof decodeUpload>[]; attachments: MessageImage[]; files: MessageFile[]
    },
    turn: TurnState,
  ): Promise<void> {
    const conv = this.store.get(conversationId)!
    const { controller } = turn
    const config = this.store.getConfig()
    // The chat's folder, whose defaults sit between the chat's own settings
    // and the global ones.
    const folder = conv.folderId ? this.store.getFolder(conv.folderId) : undefined
    // A retry re-runs the last message you sent: whatever came after it (a
    // failed or unwanted reply, its tool calls) is dropped, and clients are
    // sent everything from that message on, replacing their copy.
    const retryFrom = retry ? lastUserIndex(conv.messages) : -1
    const history = retry ? conv.messages.slice(0, retryFrom + 1) : [...conv.messages]
    // Everything before here stays as it is for the whole turn, so clients
    // are only ever sent what comes after.
    const tailFrom = retry ? retryFrom : history.length
    const base = lmStudioBase(config)
    const tail = new TailPublisher(
      (messages, opts) => this.store.setMessages(conversationId, messages, { ...opts, from: tailFrom }),
      () => this.publishTail(conversationId, tailFrom),
    )
    const fail = (message: string, statusText: string): void => {
      tail.commit([...history, { id: newId(), role: 'error', text: message }])
      this.publish(conversationId, '', statusText, null)
    }

    if (!retry) {
      const message: Message = { id: newId(), role: 'user', text }
      // Images already stored come first (photos saved to writing before
      // sending, or a branch's originals), then new ones, saved now so the
      // message carries their ids and a retry can re-send them.
      const stored = uploads.map((u) => this.store.saveImage(conversationId, u))
      if (attachments.length || stored.length) message.images = [...attachments, ...stored]
      // Text files travel on the message itself, so a retry or a branch sends them again.
      if (files.length) message.files = files
      history.push(message)
    }
    // The message being sent -- on a retry, the one being sent again.
    const sent = history[history.length - 1]!
    // Only sending a message moves a chat up the list; everything after
    // that (the reply, its errors) leaves its place alone.
    tail.commit(history, { touch: true })

    if (!config.model) {
      this.running.delete(conversationId)
      fail('No model selected. Choose one in Settings.', 'no model')
      return
    }

    const startedAt = Date.now()
    const status = (text: string): void => this.publish(conversationId, 'pending', text, startedAt)
    // The model picked in Settings is still loading: sent now, the request
    // would have LM Studio JIT-load a second copy alongside it. Whatever
    // the load's outcome, the turn then goes ahead; a failed load's reason
    // comes back from LM Studio as it would have anyway.
    const load = this.loads.inFlight(config.model)
    if (load) {
      status(`loading ${config.model}...`)
      if (!await loadedOrStopped(load, controller.signal)) {
        this.running.delete(conversationId)
        fail('Stopped.', 'stopped')
        return
      }
    }
    status('thinking...')
    const sources = {
      readImage: (id: string) => this.store.readImage(id),
      capabilities: (c: ServerConfig) => this.capabilities(c),
      memories: this.memories,
    }
    const { body, cap, memory } = await requestFor(sources, conv, folder, config, history, text, sent)

    const stallSeconds = Number(config.stallSeconds) || 0
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const armWatchdog = (): void => {
      clearTimeout(watchdog)
      if (!stallSeconds) return
      watchdog = setTimeout(() => {
        turn.stalled = true
        controller.abort(new DOMException('stalled', 'AbortError'))
      }, stallSeconds * 1000)
    }

    const transcript = new Transcript(history)
    transcript.noteMemories(memory?.used ?? [])
    let instance: string | null = null
    let completed = false
    let responseId: string | null = null
    const meta = (): ReplyMeta => ({ model: config.model, instance, elapsed: ((Date.now() - startedAt) / 1000).toFixed(1), responseId })
    const snapshot = (): void => tail.snapshot(() => transcript.visible())
    const finalize = (): void => {
      transcript.finish(meta())
      tail.commit(transcript.visible())
    }
    /** The turn ended early: what it had, then a note saying why. */
    const cutShort = (text: string, statusText: string): void => {
      finalize()
      tail.commit([...transcript.all(), { id: newId(), role: 'error', text }])
      this.publish(conversationId, '', statusText, null)
    }

    let succeeded = false
    let releaseSlot: (() => void) | undefined

    try {
      // Wait here rather than inside LM Studio, where a queued request is
      // silent: the watchdog starts only once the model is really on it.
      if (!this.slots.free('turn')) {
        status('waiting for a free slot...')
        releaseSlot = await this.slots.acquire('turn', controller.signal)
        status('thinking...')
      } else {
        releaseSlot = await this.slots.acquire('turn', controller.signal)
      }
      armWatchdog()

      // One reply may take several rounds: when the model writes a tool call as text that LM Studio does not run,
      // it is run here (leaked-tools.ts, plugin-tools.ts) and the model carries on from where it stopped.
      const integrations = (body.integrations ?? []) as Integration[]
      const plugins = integrations.map((i) => i.id)
      // The links you wrote: the only ones lm-chat itself will fetch_page.
      const links = yourLinks(text, history)
      const roundStats: ReplyStats[] = []
      const results: string[] = []
      let shown = ''
      for (let round = 0; ; round++) {
        completed = false
        const res = await lmStudioFetch(config, '/api/v1/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(round ? { ...body, input: continuationInput(body.input, results, shown) } : body),
          signal: controller.signal,
        })

        if (!res.ok) {
          const why = await describeHttpError(res)
          if (round) cutShort(`The reply was cut short after a tool call: ${why}`, `HTTP ${res.status}`)
          else fail(why, res.status === 401 ? 'auth failed' : `HTTP ${res.status}`)
          return
        }
        if (!res.body) throw new Error('LM Studio returned no stream')

        // The text of this round, and of the message now streaming, raw; the reader gets it with any tool calls written as text taken out.
        let roundText = ''
        let raw = ''
        let sentLength = 0
        const show = (done: boolean): void => {
          const visible = visibleText(raw, done)
          if (visible.length <= sentLength) return
          const piece = visible.slice(sentLength)
          sentLength = visible.length
          shown += piece
          transcript.messageDelta(piece)
        }
        const toolsBefore = transcript.produced.length
        // A tool call LM Studio couldn't parse (the model left out "arguments", say): told to the model, not the end of the reply.
        let unreadable: string | null = null

        reading: for await (const evt of sseEvents(res.body, armWatchdog)) {
          switch (evt.type) {
            case 'chat.start':
              if (evt.model_instance_id) instance = evt.model_instance_id
              break
            case 'model_load.start':
              status('loading model...')
              break
            case 'model_load.progress':
              status(`loading model ${Math.round((evt.progress || 0) * 100)}%`)
              break
            case 'prompt_processing.start':
              status('reading prompt...')
              break
            case 'prompt_processing.progress':
              status(`reading prompt ${Math.round((evt.progress || 0) * 100)}%`)
              break
            case 'reasoning.start':
              status('reasoning...')
              transcript.startReasoning()
              snapshot()
              break
            case 'reasoning.delta':
              transcript.reasoningDelta(evt.content || '')
              snapshot()
              break
            case 'reasoning.end':
              transcript.closeReasoning()
              snapshot()
              break
            case 'message.start':
              status('writing...')
              transcript.closeReasoning()
              raw = ''
              sentLength = 0
              break
            case 'message.delta':
              raw += evt.content || ''
              roundText += evt.content || ''
              show(false)
              snapshot()
              break
            case 'message.end':
              show(true)
              raw = ''
              sentLength = 0
              transcript.endMessage(meta())
              snapshot()
              break
            case 'tool_call.start':
              transcript.startTool(evt.tool)
              status('calling a tool...')
              snapshot()
              break
            case 'tool_call.name':
            case 'tool_call.arguments': {
              const name = evt.tool_name || evt.tool
              if (!name) break
              transcript.nameTool(name, evt.provider_info?.plugin_id, evt.arguments)
              status(`using ${name}...`)
              snapshot()
              break
            }
            case 'tool_call.success':
              transcript.toolResult(evt)
              snapshot()
              break
            case 'tool_call.failure':
              transcript.toolFailure(evt)
              snapshot()
              break
            case 'error': {
              const message = evt.error?.message || 'LM Studio reported an error'
              if (/failed to parse tool call/i.test(message) && round + 1 < MAX_TOOL_ROUNDS) {
                unreadable = message
                break reading
              }
              throw new Error(message)
            }
            case 'chat.end': {
              completed = true
              if (evt.result?.response_id) {
                responseId = evt.result.response_id
                this.store.patch(conversationId, { responseId }, { touch: false })
              }
              const s = replyStats(evt.result?.stats, cap)
              if (s) roundStats.push(s)
              break
            }
            default:
              break
          }
        }
        if (unreadable) {
          show(true)
          transcript.toolFailure({ type: 'tool_call.failure', reason: `LM Studio couldn't read this call: ${unreadable}` })
          const name = [...transcript.produced].reverse().find((m) => m.role === 'tool')?.name || 'the tool'
          results.push(
            `[${name} was not run: LM Studio couldn't read the call (${unreadable}). If you still need it, call it again ` +
            `with its parameters inside "arguments", like {"name": "${name}", "arguments": {...}}.]`,
          )
          transcript.endMessage(meta())
          snapshot()
          status('thinking...')
          console.log(`[engine] tool call LM Studio couldn't parse; asking the model again (${unreadable})`)
          continue
        }
        if (!completed) break
        show(true)

        // Calls LM Studio ran show as tool messages, and may be echoed as text too: those are not run again.
        const ran = transcript.produced.slice(toolsBefore).filter((m) => m.role === 'tool' && m.plugin !== AUTO_LOADED).map((m) => m.name ?? '')
        const unrun = leakedToolCalls(roundText).filter((c) => {
          const i = ran.indexOf(c.name)
          if (i < 0) return true
          ran.splice(i, 1)
          return false
        })
        if (!unrun.length || !this.runTool || !plugins.length || round + 1 >= MAX_TOOL_ROUNDS) {
          if (unrun.length) console.log(`[engine] ${unrun.length} tool call(s) written as text left unrun (${unrun.map((c) => c.name).join(', ')})`)
          break
        }
        transcript.endMessage(meta())
        // A tool may run for minutes (research fetches pages): the stall watchdog waits for the model, not for it.
        clearTimeout(watchdog)
        for (const call of unrun) {
          transcript.startTool(undefined)
          transcript.nameTool(call.name, undefined, call.args)
          status(`using ${call.name}...`)
          snapshot()
          try {
            const allowed = pluginsFor(call, integrations, links)
            if ('refused' in allowed) throw new Error(allowed.refused)
            const { output, plugin } = await this.runTool(call.name, call.args, allowed.plugins)
            transcript.nameTool(call.name, plugin, call.args)
            transcript.toolResult({ type: 'tool_call.success', tool_name: call.name, output })
            results.push(toolResultText(call, true, output))
          } catch (err) {
            transcript.toolFailure({ type: 'tool_call.failure', tool_name: call.name, reason: (err as Error).message })
            results.push(toolResultText(call, false, (err as Error).message))
          }
          snapshot()
          if (controller.signal.aborted) throw new DOMException('stopped', 'AbortError')
        }
        status('thinking...')
        armWatchdog()
      }
      transcript.setStats(mergeStats(roundStats))

      if (completed) {
        finalize()
        this.publish(conversationId, 'live', 'connected', null)
        succeeded = true
      } else {
        // LM Studio closed the stream without a chat.end. It logs why on its
        // side (an MCP tool hitting its 60-second limit, most often) but
        // sends no error frame, so without this the turn would pass as a
        // finished reply with a tool call left hanging and nothing said.
        console.log(`[engine] stream ended without chat.end (${transcript.producedAnything() ? 'partial reply kept' : 'nothing produced'})`)
        cutShort(
          'LM Studio closed the connection before the reply finished and did not say why; its server log has the reason. ' +
          "After a tool call it is usually one of two things: the tool ran past LM Studio's 60-second limit (ask for less and retry), " +
          'or the plugin process had died (just retry).',
          'interrupted',
        )
      }
    } catch (err) {
      if (completed) {
        // The reply arrived in full and the connection dropped afterwards.
        finalize()
        this.publish(conversationId, 'live', 'connected', null)
        succeeded = true
      } else if (turn.stalled) {
        cutShort(
          `No output from LM Studio for ${stallSeconds}s, so the reply was abandoned. It may still be working on a long tool call.`,
          'no response',
        )
      } else if ((err as Error)?.name === 'AbortError') {
        cutShort('Stopped.', 'stopped')
      } else if (transcript.producedAnything()) {
        cutShort(`The reply was cut short: ${(err as Error).message}`, 'interrupted')
      } else {
        fail(
          `Couldn't reach LM Studio at ${base}. Check that its server is running. ` +
          `(${(err as Error).message})`,
          "can't reach LM Studio",
        )
      }
    } finally {
      clearTimeout(watchdog)
      tail.close()
      releaseSlot?.()
      this.running.delete(conversationId)
      this.publishTail(conversationId, tailFrom)
    }

    // After the turn is released, so the user can already send the next one;
    // that turn simply replays a little more until the summary lands.
    if (succeeded) {
      await this.compact(conversationId)
      await this.title(conversationId)
    }
  }
}
