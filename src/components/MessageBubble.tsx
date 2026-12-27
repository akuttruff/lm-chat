import { Suspense, lazy, memo, useState } from 'react'
import { FileText, Maximize2, PenLine } from 'lucide-react'
import type { MessageFile, MessageImage, MessageRole, ReplyStats } from '../types.ts'
import { charCount } from '../lib/textFiles'
import SpeakButton, { SpeechPlayer } from './SpeakButton'
import CopyButton from './CopyButton'
import SaveButton from './SaveButton'
import ReaderView from './ReaderView'
import LinkedText from './LinkedText'

const MarkdownText = lazy(() => import('./MarkdownText'))

interface MessageBubbleProps {
  /** The message's id: with it, a finished reply gets a button to read it aloud. */
  id?: string
  role: MessageRole
  text?: string
  /** User messages: the images sent with the text. */
  images?: MessageImage[]
  /** User messages: the text files sent with it. */
  files?: MessageFile[]
  /** User messages with photos, in a chat with writing on: save them as pages of the writing archive. */
  onSaveToWriting?: (messageId: string) => Promise<void>
  model?: string
  /** The specific LM Studio instance that answered, preferred over `model`. */
  instance?: string
  elapsed?: string
  streaming?: boolean
  stats?: ReplyStats
  /** The chat's name: the title of the reading view a reply opens into. */
  title?: string
}

/** "Page 12", "Pages 12 and 13", "Pages 12, 13 and 14". */
function pagesLabel(pages: number[]): string {
  if (pages.length === 1) return `Page ${pages[0]}`
  return `Pages ${pages.slice(0, -1).join(', ')} and ${pages[pages.length - 1]}`
}

/** 9003 reads better as 9.0K in a footer; small counts stay exact. */
const compact = (n: number): string => (n >= 10000 ? `${(n / 1000).toFixed(1)}K` : String(n))

/**
 * The cost of a reply, in LM Studio's own numbers: generation speed, what
 * went in and came out, and how long the first token took. That last one is
 * the number to watch -- it's prompt reading plus any wait in the queue,
 * the part of a slow reply that isn't the model writing.
 */
function statsLine(s: ReplyStats): string {
  const thinking = s.reasoningTokens > 0 ? ` (${compact(s.reasoningTokens)} thinking)` : ''
  return `${s.tokensPerSecond} tok/s · ${compact(s.inputTokens)} in / ${compact(s.outputTokens)} out${thinking}` +
    ` · ${s.firstTokenSeconds}s to first token`
}

function MessageBubble({
  id, role, text, images, files, onSaveToWriting, model, instance, elapsed, streaming, stats, title,
}: MessageBubbleProps) {
  const isError = role === 'error'
  const wrapClass = `msg ${isError ? 'error' : role}`
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)

  return (
    // The id lets a selection in the reply be looked up (useSelectionLookup).
    <div className={wrapClass} data-message-id={role === 'assistant' && id ? id : undefined}>
      {images && images.length > 0 && (
        // Above the words, as they were attached; tap one for the full size.
        <div className="bubble-images">
          {images.map((img) => (
            <a key={img.id} href={`/api/images/${img.id}`} target="_blank" rel="noreferrer" title={img.name}>
              <img src={`/api/images/${img.id}`} alt={img.name} loading="lazy" />
            </a>
          ))}
        </div>
      )}
      {images && images.length > 0 && images.every((img) => img.page != null) && (
        <div className="saved-writing">
          <PenLine size={13} aria-hidden="true" />
          {pagesLabel(images.map((img) => img.page!))} of writing
        </div>
      )}
      {images && images.length > 0 && onSaveToWriting && id && !images.every((img) => img.page != null) && (
        <button
          type="button"
          className="save-writing"
          disabled={saving}
          onClick={() => { setSaving(true); void onSaveToWriting(id).finally(() => setSaving(false)) }}
        >
          <PenLine size={13} aria-hidden="true" />
          {saving ? 'Saving…' : `Save ${images.length === 1 ? 'page' : `${images.length} pages`} to writing`}
        </button>
      )}
      {files && files.length > 0 && (
        // Folded to a name and size, as they were attached; open one to read it.
        <div className="bubble-files">
          {files.map((f, i) => (
            <details key={`${f.name}-${i}`} className="bubble-file">
              <summary title={f.name}>
                <FileText size={14} aria-hidden="true" />
                <span className="name">{f.name}</span>
                <span className="size">{charCount(f.text.length)}</span>
              </summary>
              <pre>{f.text}</pre>
            </details>
          ))}
        </div>
      )}
      {(text || role !== 'user') && (
      <div className="bubble">
        {role === 'assistant' && !streaming ? (
          <div className="md">
            {/* The words are readable at once; formatting follows a moment later. */}
            <Suspense fallback={text}>
              <MarkdownText text={text ?? ''} />
            </Suspense>
          </div>
        ) : (
          // Plain text while tokens arrive. Re-parsing the markdown of a
          // long reply on every token is quadratic in its length, and it is
          // what made a large conversation stutter. Half-written markdown
          // renders badly anyway -- unclosed fences, partial tables -- so
          // formatting once the reply settles also looks better. Your own
          // words aren't Markdown, but their addresses are links.
          role === 'user' && text ? <LinkedText text={text} /> : text
        )}
        {streaming && <span className="cursor" />}
      </div>
      )}
      {role === 'assistant' && !streaming && (model || (id && text)) && (
        <div className="msg-foot">
          {id && text && <SpeakButton id={id} text={text} title={title} />}
          {text && <CopyButton text={text} label="Copy reply" />}
          {text && <SaveButton text={text} />}
          {text && (
            <button type="button" className="copy-btn" aria-label="Open in reading view" title="Reading view" onClick={() => setReading(true)}>
              <Maximize2 size={14} aria-hidden="true" />
            </button>
          )}
          {reading && text && <ReaderView text={text} title={title || 'Reply'} onClose={() => setReading(false)} />}
          {model && (
            <div className="meta">
              {instance || model} &middot; {elapsed}s
              {stats && <span className="meta-stats"> &middot; {statsLine(stats)}</span>}
              {stats?.capped && <span className="meta-capped"> &middot; cut off at the reply length cap</span>}
            </div>
          )}
        </div>
      )}
      {role === 'assistant' && !streaming && id && text && (
        <SpeechPlayer id={id} />
      )}
    </div>
  )
}

// Memoised: during streaming only the final message changes, but every
// message re-rendered -- and for assistant text that meant re-parsing all
// the markdown in the thread on every token.
export default memo(MessageBubble)
