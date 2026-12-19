import type { Store } from './store.ts'
import { fitReasoning, manifestCapability, type ReasoningCapability } from './capabilities.ts'
import { MEMORY_PLUGIN, WRITING_PLUGIN, type Memories } from './memory.ts'
import { type Integration, researchIntegration, yourLinks } from './tool-policy.ts'
import { buildHistoryPrompt, historyLimit } from './history.ts'
import type { Conversation, Folder, Message, MessageFile, MessageImage, ServerConfig } from '../src/types.ts'
import { fileBlock } from '../src/lib/textFiles.ts'

/**
 * A turn's request to /api/v1/chat, assembled: the input as the model sees
 * it, the limits, the reasoning level, the tools and the system prompt.
 */

/** What a request is assembled from besides the chat, its folder and Settings. */
export interface RequestSources {
  /** Where this turn's pictures are read back from. */
  readImage: Store['readImage']
  /** How to learn what a model accepts. */
  capabilities: (config: ServerConfig) => Promise<ReasoningCapability | null>
  /** The shared memory pool, read into the prompt for chats with memory on. */
  memories: Memories
}

/** A Settings number field: blank, junk or 0 means "no cap". */
export function outputCap(raw: string): number {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

// --- the date, in every message ---------------------------------------------

/**
 * The message as sent to the model: your text, then a line saying when it
 * was sent. The model has no clock, and "what's my forecast for today" or
 * "how many days until Friday" needs one; a tool call for it costs a whole
 * extra round trip (prompt re-read and all), every time. Stamped on the
 * message -- the part of the prompt that is new anyway -- it costs nothing
 * and leaves LM Studio's cached prefix alone, where a line at the top of
 * the system prompt would invalidate it every turn. The saved message is
 * never changed; only what's sent.
 */
/**
 * Tells the model what the stamp is, so it reads as "now" and not as a
 * footer to ignore: in tests the model worked that out unprompted, but a
 * stated rule is cheaper than a lucky inference, and it covers filling
 * date parameters for tools too.
 */
export const DATE_NOTE =
  'Each message from the user ends with a [Sent ...] line: the date and time it was sent. That is the current ' +
  "date and time -- treat it as 'now' for anything time-relative (today, tomorrow, this week, how long until) " +
  'and when filling date parameters for tools.'

/**
 * How to write a link. Left to itself the model names a site bare
 * ("see oregonlegislature.gov"), which the page can't tell from a file name,
 * so it isn't linked. A deep address written from memory is often wrong, so
 * one goes only where the model read it or was given it.
 */
export const LINKS_NOTE =
  'When you point the user to a website or page, write it as a Markdown link with its full address, such as ' +
  '[Oregon State Legislature](https://www.oregonlegislature.gov), never a bare name like oregonlegislature.gov. ' +
  'Link a specific page only when you read its address in a tool result or the user gave it to you; otherwise ' +
  "link the site's home page. Do not put addresses in code formatting."

/**
 * How to hand the user a file: the page shows a fence named as a file as
 * one they can save, and the server makes the formats a model can't write
 * (server/files.ts). Fixed text, so it costs the prompt cache nothing.
 */
export const FILES_NOTE =
  'When the user asks for a file or a document to download, or you write a complete file of any kind (a whole web page, ' +
  'script or data set), write its complete contents in one fenced code block whose ' +
  'info string is the language and then a file name, such as ```html trip-plan.html or ```csv budget.csv. The app shows ' +
  'it as a file the user can save. It also makes files you cannot write as text: for a PDF or Word document (.pdf, .docx, ' +
  '.odt, .rtf) write the content as Markdown, or as HTML when the layout matters, under that name (```markdown ' +
  'cover-letter.pdf); for an Excel spreadsheet write CSV named .xlsx (```csv budget.xlsx), with amounts like $1200.50 or ' +
  '15% (no thousands commas), formulas like =SUM(B2:B9) where totals belong, and quotes around any cell that holds a ' +
  'comma, formulas included; for a PNG image write SVG named ' +
  '.png. HTML for a PDF or an image is drawn offline, so keep its styles and scripts inline. One block per file, the whole ' +
  'file inside it; only make a file when one is asked for or clearly useful.'

export function stampInput(text: string, now: Date = new Date()): string {
  const when = now.toLocaleString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  })
  return text ? `${text}\n\n[Sent ${when}]` : `[Sent ${when}]`
}

/**
 * What the model is told about photos saved to the writing archive with
 * this message, so it knows which pages they are without asking.
 */
export function pagesNote(images: MessageImage[] | undefined): string {
  const pages = (images ?? []).map((i) => i.page).filter((p): p is number => p != null)
  if (!pages.length) return ''
  const which = pages.length === 1 ? `page ${pages[0]}` : `pages ${pages.slice(0, -1).join(', ')} and ${pages[pages.length - 1]}`
  return `[${pages.length === 1 ? 'This photo was' : 'These photos were'} saved to the writing archive as ${which}. ` +
    `${pages.length === 1 ? 'Its transcript is' : 'Their transcripts are'} made in the background; list_pages shows when ${pages.length === 1 ? "it's" : "they're"} ready.]`
}

/** The text the model reads for this turn: the message's files in full, then its words. */
export function withFiles(text: string, files: MessageFile[] | undefined): string {
  if (!files?.length) return text
  return [...files.map(fileBlock), text].filter(Boolean).join('\n\n')
}

/** The request's `input`: plain text, or text-and-image parts when the message has images. */
export function inputFor(readImage: Store['readImage'], text: string, images: MessageImage[] | undefined, files?: MessageFile[]): string | Record<string, string>[] {
  const stamped = stampInput(withFiles(text, files))
  if (!images?.length) return stamped
  const parts: Record<string, string>[] = [{ type: 'text', content: stamped }]
  for (const img of images) {
    const stored = readImage(img.id)
    // Gone from disk (a backup restored elsewhere): the name still tells the model something was here.
    if (!stored) { parts[0]!.content = `[image ${img.name} is no longer available]\n\n${stamped}`; continue }
    parts.push({ type: 'image', data_url: `data:${stored.mime};base64,${stored.bytes.toString('base64')}` })
  }
  return parts
}

/**
 * The request for one turn: the model, the input (with this turn's
 * pictures), the limits, the reasoning level, the tools, and the whole
 * conversation replayed as the system prompt. Settings resolve chat, then
 * folder, then global.
 */
export async function requestFor(
  sources: RequestSources,
  conv: Conversation,
  folder: Folder | undefined,
  config: ServerConfig,
  history: Message[],
  text: string,
  sent: Message,
): Promise<{ body: Record<string, unknown>; cap: number; memory: ReturnType<Memories['context']> | null }> {
  // With images, the input is parts: the text, then each image as a data
  // URL (LM Studio's /api/v1/chat takes {type:'image', data_url}). Only
  // this turn carries them; the transcript names them afterwards.
  const body: Record<string, unknown> = { model: config.model, input: inputFor(sources.readImage, [text, pagesNote(sent.images)].filter(Boolean).join('\n\n'), sent.images, sent.files), stream: true }
  const ctx = Number.parseInt(config.contextLength, 10)
  // Applied at load time: sending it every turn makes LM Studio JIT-load a new
  // model instance per message instead of reusing the loaded one.
  if (Number.isFinite(ctx) && ctx > 0) body.context_length = ctx
  const cap = outputCap(config.maxOutputTokens)
  if (cap) body.max_output_tokens = cap
  // Chat, then folder, then Settings. `||` for the folder and Settings:
  // an unset level is stored as '' and means inherit, not "no reasoning".
  // A chat's saved level may predate a model switch (medium, say, on a
  // model that only takes off|on), which LM Studio rejects outright.
  const requested = conv.reasoning ?? (folder?.reasoning || config.reasoning || null)
  const reasoning = requested
    ? fitReasoning(requested, (await sources.capabilities(config)) ?? manifestCapability(config.model))
    : null
  if (reasoning) body.reasoning = reasoning
  // A chat with its pen button on works with the writing archive alone: no
  // web research, no memory tools and no memories in the prompt, so the
  // model works from your pages and nothing else. (The brain button's
  // setting is kept, and applies again once the pen is off.) Any other chat
  // gets web research always (fetch_page only once you've written a link:
  // see tool-policy.ts), and memory when its brain button is on, which is
  // off by default.
  const writingOn = conv.writing === true
  const memoryOn = !writingOn && (conv.memory ?? false)
  const integrations: Integration[] = writingOn
    ? [{ type: 'plugin', id: WRITING_PLUGIN }]
    : [researchIntegration(yourLinks(text, history))]
  if (memoryOn) integrations.push({ type: 'plugin', id: MEMORY_PLUGIN })
  body.integrations = integrations
  // Every turn carries its own context, so no turn depends on the last one
  // having succeeded.
  const limit = historyLimit(config.historyChars)
  // Which memories: the chat's own pick, else automatic.
  const memory = memoryOn ? sources.memories.context(4000, conv.memorySelection) : null
  // The date and files notes go first and never change, so they cost the
  // prompt cache nothing; the stamp it refers to rides on each message (see
  // stampInput).
  const systemPrompt = [DATE_NOTE, LINKS_NOTE, FILES_NOTE, config.systemPrompt.trim(), memory?.block].filter(Boolean).join('\n\n')
  const prompt = buildHistoryPrompt(systemPrompt, history, limit, conv.summary)
  if (prompt) body.system_prompt = prompt
  return { body, cap, memory }
}
