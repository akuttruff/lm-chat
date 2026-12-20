/**
 * The bridge's client for lm-chat's HTTP API: the calls the bridge makes and
 * the one event stream it waits on.
 *
 * Kept apart from the radio side so the request/response logic can be driven
 * against a stub server rather than a running app, and so the radio code never
 * has to know what an SSE frame looks like.
 *
 * Assumptions, read off server/api.ts and server/engine.ts:
 *
 * - `GET /api/chats` lists conversations, each with `name` and `id`. The bridge
 *   reuses a conversation called "Meshtastic" rather than making one per visit,
 *   so the mesh's history stays in one thread.
 * - `POST /api/chats` makes an empty conversation and returns it.
 * - `POST /api/chats/:id/turns` with `{ text }` starts a turn and answers 202 at
 *   once; the turn outlives the request. A second turn while one is running is
 *   a 409, which the bridge treats as "wait", not as an error.
 * - `POST /api/chats/:id/stop` stops the turn in flight.
 * - `GET /api/events` is an SSE stream of `data: {json}` frames. A `tail` frame
 *   carries the messages a turn added; a `status` frame whose `state` is
 *   'pending' means a turn is running, and the empty state means it has ended.
 *   Waiting on `status` rather than polling is what tells the bridge the reply
 *   is finished and complete.
 */

/**
 * What the bridge needs from lm-chat. Split from the radio side so the HTTP
 * client can be driven without a radio, and the radio code knows nothing about
 * HTTP.
 */
export interface LmChat {
  /** Post a message and return once the reply has finished. */
  ask(text: string): Promise<string>
  /** Ask lm-chat to stop the reply in flight. */
  stop(): void
  /** Start a fresh conversation in lm-chat. */
  newConversation(): Promise<void>
  /** Hand one lm-chat event-stream frame to the turn being awaited. */
  feed(frame: unknown): void
}

/**
 * The bridge's whole behaviour on one inbound packet, with the I/O behind these
 * two interfaces so it can be driven without a radio or a running server.
 */
export interface BridgeIO extends LmChat {
  /** Send text to a node on the mesh. */
  send(node: number, text: string): void
}

/** What the bridge needs from a conversation it found or made. */
export interface Chat {
  id: string
  name: string
}

/** The name the mesh's shared conversation carries, in the web app's list. */
export const MESH_CHAT_NAME = 'Meshtastic'

/** How long a turn may take before the bridge gives up on it. */
const TURN_TIMEOUT_MS = 5 * 60_000

/**
 * Talk to lm-chat over HTTP, waiting for each turn to finish.
 *
 * `fetch` and the event stream are injected so a test can drive the whole
 * request/response path without a server, while production passes the real ones.
 */
export class LmChatClient implements LmChat {
  private chat: Chat | null = null
  private pending: Waiting | null = null

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly log: (message: string) => void = (m) => console.log(`[mesh] ${m}`),
  ) {}

  /**
   * Find the mesh conversation, or make it.
   *
   * Called before the first turn rather than at start-up, so a bridge that
   * starts while lm-chat is down still comes up and retries when a message
   * arrives.
   */
  async ensureChat(): Promise<string> {
    if (this.chat) return this.chat.id

    const list = await this.getJson<{ items?: Chat[] }>('/api/chats')
    const found = (list.items ?? []).find((c) => c.name === MESH_CHAT_NAME)
    if (found) {
      this.chat = { id: found.id, name: found.name }
      return found.id
    }

    const made = await this.postJson<Chat>('/api/chats', {})
    this.chat = { id: made.id, name: MESH_CHAT_NAME }
    this.log(`created the "${MESH_CHAT_NAME}" conversation`)
    return made.id
  }

  /**
   * Send a question and return the reply the model wrote.
   *
   * The turn is started and then awaited on the event stream: the reply is
   * taken from the `tail` frames that follow, so what comes back over the radio
   * is what the web app shows, character for character.
   */
  async ask(text: string): Promise<string> {
    const id = await this.ensureChat()

    const waiting = new Waiting(id, TURN_TIMEOUT_MS)
    this.pending = waiting

    const res = await this.fetchImpl(`${this.url}/api/chats/${encodeURIComponent(id)}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })

    // 409 means a turn is already running on this conversation. That is not a
    // failure: the question is queued behind the one in flight.
    if (!res.ok && res.status !== 409) {
      this.pending = null
      throw new Error(`lm-chat refused the turn (${res.status})`)
    }

    try {
      return await waiting.promise
    } finally {
      this.pending = null
    }
  }

  /** Stop whatever is being generated for the mesh conversation. */
  stop(): void {
    const id = this.chat?.id
    if (!id) return
    void this.fetchImpl(`${this.url}/api/chats/${encodeURIComponent(id)}/stop`, { method: 'POST' })
      .catch(() => undefined)
    // Let the turn's own end-of-turn frame resolve the waiter; ask() is already
    // awaiting it and must not be left hanging.
    this.pending?.cancel('Stopped.')
  }

  /** Drop the conversation so the next turn starts a fresh one. */
  async newConversation(): Promise<void> {
    const made = await this.postJson<Chat>('/api/chats', {})
    this.chat = { id: made.id, name: MESH_CHAT_NAME }
    // The web app titles new chats itself; pin the name so the next restart
    // finds this one instead of making another.
    await this.fetchImpl(`${this.url}/api/chats/${encodeURIComponent(made.id)}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: MESH_CHAT_NAME }) })
      .catch(() => undefined)
  }

  /**
   * Hand one SSE frame to the turn being waited on, if there is one.
   *
   * This is the seam the event-stream reader uses: frames for other
   * conversations, and frames arriving between turns, are ignored.
   */
  feed(frame: unknown): void {
    this.pending?.feed(frame)
  }

  private async getJson<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.url}${path}`)
    if (!res.ok) throw new Error(`lm-chat returned ${res.status} for ${path}`)
    return await res.json() as T
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`lm-chat returned ${res.status} for ${path}`)
    return await res.json() as T
  }
}

/**
 * One turn being waited on, fed by the event stream.
 *
 * The reply is whatever the assistant messages in the `tail` frames after the
 * turn started, joined with blank lines -- reasoning and tool output are
 * skipped, because a radio has no use for them and the page limit is tight.
 */
export class Waiting {
  readonly promise: Promise<string>
  private resolve!: (value: string) => void
  private reject!: (reason: Error) => void
  private readonly parts: string[] = []
  private settled = false
  private readonly timer: ReturnType<typeof setTimeout>

  constructor(private readonly conversationId: string, timeoutMs: number) {
    this.promise = new Promise<string>((res, rej) => {
      this.resolve = res
      this.reject = rej
    })
    this.timer = setTimeout(() => this.fail(new Error('the reply took too long')), timeoutMs)
  }

  /**
   * Fold one SSE frame into the answer.
   *
   * Returns true when the turn is over, so the stream reader can stop.
   */
  feed(frame: unknown): boolean {
    const event = frame as { type?: string; payload?: Record<string, unknown> }
    if (!event || typeof event.type !== 'string') return false
    if (event.payload?.conversationId !== this.conversationId) return false

    if (event.type === 'tail') {
      const messages = event.payload.messages as { role?: string; text?: string }[] | undefined
      for (const m of messages ?? []) {
        if (m.role !== 'assistant' && m.role !== 'error') continue
        if (typeof m.text === 'string' && m.text !== '') this.parts.push(m.text)
      }
      return false
    }

    if (event.type === 'status') {
      // 'pending' means a turn is running. The engine publishes the empty state
      // when the turn ends, which is the signal to stop waiting.
      const state = event.payload.state
      if (state === '' || state === undefined) {
        this.done()
        return true
      }
    }
    return false
  }

  /** Give up early, for a stop or a timeout. */
  cancel(reason: string): void {
    this.parts.push(reason)
    this.done()
  }

  private done(): void {
    if (this.settled) return
    this.settled = true
    clearTimeout(this.timer)
    this.resolve(this.parts.join('\n\n'))
  }

  private fail(err: Error): void {
    if (this.settled) return
    this.settled = true
    clearTimeout(this.timer)
    this.reject(err)
  }
}

/**
 * Read lm-chat's SSE stream, feeding every frame to `onFrame`.
 *
 * Reconnects on its own: a bridge that stopped listening because the app
 * restarted would never answer again. Returns a close function.
 */
export function watchEvents(
  url: string,
  onFrame: (frame: unknown) => void,
  fetchImpl: typeof fetch = fetch,
): () => void {
  let closed = false
  let controller: AbortController | null = null

  const run = async (): Promise<void> => {
    while (!closed) {
      controller = new AbortController()
      try {
        const res = await fetchImpl(`${url}/api/events`, { signal: controller.signal, headers: { Accept: 'text/event-stream' } })
        if (!res.ok || !res.body) throw new Error(`events returned ${res.status}`)

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })

          // Frames are separated by a blank line; keep the remainder, which may
          // be the start of the next one.
          let cut = buffer.indexOf('\n\n')
          while (cut !== -1) {
            const chunk = buffer.slice(0, cut)
            buffer = buffer.slice(cut + 2)
            for (const line of chunk.split('\n')) {
              if (!line.startsWith('data: ')) continue
              try {
                onFrame(JSON.parse(line.slice(6)))
              } catch {
                // A frame this build does not know: ignore it.
              }
            }
            cut = buffer.indexOf('\n\n')
          }
        }
      } catch {
        // The stream dropped: fall through and reconnect.
      }
      if (closed) return
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  void run()
  return () => {
    closed = true
    controller?.abort()
  }
}
