import type { Slots } from './slots.ts'
import { cheapestReasoning, manifestCapability, type ReasoningCapability } from './capabilities.ts'
import { describeHttpError, lmStudioFetch } from './lm-studio.ts'
import { sseEvents } from './stream.ts'
import type { ServerConfig } from '../src/types.ts'

/**
 * Looking up a phrase in a reply: a short explanation of a word or passage
 * the person selected, written by the chat model with its reasoning at the
 * cheapest setting, and streamed straight back to the one client that asked.
 * Nothing is stored and nothing goes out on the bus: the answer lives in the
 * overlay until it closes.
 */

/** The longest phrase that can be looked up; past this it is a passage to discuss in the chat. */
export const MAX_PHRASE_CHARS = 500
/** Follow-ups asked inside one overlay; more than this belongs in the chat. */
export const MAX_FOLLOWUPS = 3
/** How much of the reply goes along, centered on the phrase. */
export const REPLY_CONTEXT_CHARS = 6000
/** Room for a few sentences, with a margin for a model that runs on. */
export const LOOKUP_MAX_TOKENS = 300
const LOOKUP_TIMEOUT_MS = 2 * 60 * 1000

export const LOOKUP_PROMPT = [
  'The person is reading a reply and selected a phrase they want explained.',
  'Explain the phrase as it is used in that reply, in one to three short sentences of plain words.',
  'Define it; do not repeat or summarize the reply. No headings, no lists, no preamble.',
  'If they ask a follow-up, answer it in the same brief way.',
].join(' ')

export interface Followup {
  q: string
  a: string
}

export interface LookupRequest {
  reply: string
  phrase: string
  sentence?: string
  /** The first explanation, once there is a follow-up to it. */
  explanation?: string
  /** Follow-ups already answered, oldest first. */
  followups?: Followup[]
  /** The follow-up being asked now; none for the first explanation. */
  question?: string
}

/**
 * The reply, cut to `REPLY_CONTEXT_CHARS` around the phrase's first
 * appearance (from the start when it can't be found), with "..." where it
 * was cut.
 */
export function replyAround(reply: string, phrase: string, limit = REPLY_CONTEXT_CHARS): string {
  if (reply.length <= limit) return reply
  const at = Math.max(0, reply.indexOf(phrase))
  let start = Math.max(0, at + Math.floor(phrase.length / 2) - Math.floor(limit / 2))
  start = Math.min(start, reply.length - limit)
  const end = start + limit
  return `${start > 0 ? '...' : ''}${reply.slice(start, end)}${end < reply.length ? '...' : ''}`
}

/** What the model is given: the reply, the phrase and its sentence, then the follow-ups so far. */
export function lookupInput({ reply, phrase, sentence, explanation, followups = [], question }: LookupRequest): string {
  const parts = [
    `<reply>\n${replyAround(reply, phrase)}\n</reply>`,
    `Selected: "${phrase}"`,
  ]
  const s = sentence?.trim()
  if (s && s !== phrase.trim()) parts.push(`In the sentence: "${s}"`)
  parts.push('What does it mean here?')
  if (question) {
    parts.push(`You answered: ${explanation ?? ''}`)
    for (const f of followups) parts.push(`They asked: ${f.q}`, `You answered: ${f.a}`)
    parts.push(`Now they ask: ${question}`)
  }
  return parts.join('\n\n')
}

export interface LookupHost {
  slots: Slots
  capabilities: (config: ServerConfig) => Promise<ReasoningCapability | null>
}

/**
 * The explanation, piece by piece as the model writes it. Waits for a
 * `'turn'` slot -- someone is waiting on this one -- and gives it back when
 * the stream ends or `signal` aborts.
 */
export async function* streamLookup(
  host: LookupHost,
  config: ServerConfig,
  input: string,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const release = await host.slots.acquire('turn', signal)
  try {
    const model = config.model
    const body: Record<string, unknown> = {
      model, system_prompt: LOOKUP_PROMPT, input, stream: true, max_output_tokens: LOOKUP_MAX_TOKENS,
    }
    const reasoning = cheapestReasoning((await host.capabilities(config)) ?? manifestCapability(model))
    if (reasoning) body.reasoning = reasoning
    const res = await lmStudioFetch(config, '/api/v1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]),
    })
    if (!res.ok || !res.body) throw new Error(await describeHttpError(res))
    for await (const evt of sseEvents(res.body, () => {})) {
      if (evt.type === 'message.delta' && evt.content) yield evt.content
      if (evt.type === 'error') throw new Error(evt.error?.message || 'LM Studio reported an error')
    }
  } finally {
    release()
  }
}

/** A lookup body as the client sent it, checked; a string says what is wrong with it. */
export interface LookupBody {
  conversationId: string
  messageId: string
  phrase: string
  sentence: string
  explanation: string
  followups: Followup[]
  question: string
}

export function parseLookup(raw: unknown): LookupBody | string {
  const b = (raw ?? {}) as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const phrase = str(b.phrase).trim()
  if (!phrase) return 'nothing selected to look up'
  if (phrase.length > MAX_PHRASE_CHARS) return `select at most ${MAX_PHRASE_CHARS} characters to look up`
  const conversationId = str(b.conversationId)
  const messageId = str(b.messageId)
  if (!conversationId || !messageId) return 'which reply is this from?'
  const question = str(b.question).trim().slice(0, 2000)
  const rawFollowups = Array.isArray(b.followups) ? b.followups : []
  if (rawFollowups.length + (question ? 1 : 0) > MAX_FOLLOWUPS) return `at most ${MAX_FOLLOWUPS} follow-ups; ask the rest in the chat`
  const followups: Followup[] = []
  for (const f of rawFollowups) {
    const q = str((f as Record<string, unknown> | null)?.q).trim().slice(0, 2000)
    const a = str((f as Record<string, unknown> | null)?.a).slice(0, 4000)
    if (!q) return 'a follow-up with no question'
    followups.push({ q, a })
  }
  const explanation = str(b.explanation).slice(0, 4000)
  if (question && !explanation) return 'a follow-up needs the explanation it follows'
  return { conversationId, messageId, phrase, sentence: str(b.sentence).slice(0, 2000), explanation, followups, question }
}
