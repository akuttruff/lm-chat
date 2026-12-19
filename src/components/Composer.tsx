import { useState, useRef, useCallback, useEffect } from 'react'
import { ArrowUp, Brain, Check, Copy, Download, Ellipsis, FileText, Folder, Gauge, Ghost, ListChecks, PanelBottomClose, Paperclip, PenLine, Square, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { ACCEPTED, prepareImage } from '../lib/images'
import { MAX_FILES_PER_MESSAGE, MAX_FILES_TOTAL_CHARS, TEXT_ACCEPT, carriesFiles, charCount, filesIn, readTextFile } from '../lib/textFiles'
import type { ImageUpload, MessageFile, MessageImage } from '../types.ts'

interface ComposerProps {
  /** `saved`: photos already saved to the writing archive (onSaveImages), sent by id; only passed when there are some. */
  onSend: (text: string, images?: ImageUpload[], files?: MessageFile[], saved?: MessageImage[]) => void
  /**
   * Save attached photos as pages of the writing archive now, before
   * sending; resolves to them as stored, with their page numbers. Given
   * only in a chat with the pen on.
   */
  onSaveImages?: (images: ImageUpload[]) => Promise<MessageImage[]>
  disabled?: boolean
  busy?: boolean
  onStop?: () => void
  reasoningLabel?: string
  onOpenReasoning?: () => void
  /** Nothing about this chat is saved while on. */
  temporaryOn?: boolean
  onToggleTemporary?: () => void
  /** Whether this chat uses memory; the chip toggles it. */
  memoryOn?: boolean
  onToggleMemory?: () => void
  /** Whether this chat has the writing archive's tools; the pen chip toggles them. */
  writingOn?: boolean
  onToggleWriting?: () => void
  /** Pick which saved memories this chat uses, instead of the automatic set. Shown only while memory is on. */
  onPickMemories?: () => void
  /** This chat's folder, or "Folder" when it isn't in one. */
  folderLabel?: string
  onOpenFolderPicker?: () => void
  /** Delete the chat that's open, without going to the drawer. Absent when there's no chat to delete. */
  onDeleteChat?: () => void
  /** The whole chat as Markdown: to the clipboard, or saved as a file. */
  onCopyChat?: () => void
  onDownloadChat?: () => void
  /** Wide screens: tuck the whole bar away to read; a button at the corner brings it back. */
  onCollapse?: () => void
}

/** An attached photo; once saved to the writing archive, as stored there, with its page. */
type Attached = ImageUpload & { saved?: MessageImage }

/** "page 12", "pages 12 and 13", "pages 12, 13 and 14". */
function pageList(pages: number[]): string {
  if (pages.length === 1) return `page ${pages[0]}`
  return `pages ${pages.slice(0, -1).join(', ')} and ${pages[pages.length - 1]}`
}

/** As many images as the server takes per message (see api.ts). */
const MAX_ATTACHMENTS = 20
const isImage = (type: string): boolean => ACCEPTED.includes(type)

export default function Composer({
  onSend, disabled, busy, onStop, reasoningLabel, onOpenReasoning, temporaryOn = false, onToggleTemporary,
  memoryOn = false, onToggleMemory, writingOn = false, onToggleWriting, onSaveImages, onPickMemories, folderLabel, onOpenFolderPicker, onDeleteChat, onCopyChat, onDownloadChat, onCollapse,
}: ComposerProps) {
  // The overflow menu at the end of the chip row: the actions you reach for
  // now and then (memories, temporary, export) live there, so the row stays
  // one line on a phone. Delete sits beside memory, well away from it.
  const [moreOpen, setMoreOpen] = useState(false)
  // The pen gives a chat the writing archive and nothing else (server/request.ts):
  // memory is set aside meanwhile, its own setting kept for when the pen goes off.
  const memoryActive = memoryOn && !writingOn
  const moreRef = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!moreOpen) return undefined
    const away = (e: PointerEvent): void => { if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false) }
    const key = (e: KeyboardEvent): void => { if (e.key === 'Escape') setMoreOpen(false) }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', key) }
  }, [moreOpen])
  const [text, setText] = useState('')
  // Images waiting to go with the next message: picked, pasted or dropped,
  // already scaled down (see prepareImage), shown as thumbnails until sent.
  const [images, setImages] = useState<Attached[]>([])
  // Text files waiting likewise, already read: their text goes with the message.
  const [files, setFiles] = useState<MessageFile[]>([])
  // Saving attached photos to the writing archive, before the message goes.
  const [savingPages, setSavingPages] = useState(false)
  const unsaved = images.filter((img) => !img.saved)
  const savedPages = images.flatMap((img) => (img.saved?.page != null ? [img.saved.page] : []))

  const saveToWriting = async (): Promise<void> => {
    if (!onSaveImages || !unsaved.length) return
    setSavingPages(true)
    try {
      const stored = await onSaveImages(unsaved.map(({ name, mime, dataUrl }) => ({ name, mime, dataUrl })))
      // Matched back by position among the unsaved; a photo removed meanwhile just drops out.
      const byUpload = new Map(unsaved.map((img, i) => [img, stored[i]]))
      setImages((prev) => prev.map((img) => (byUpload.get(img) ? { ...img, saved: byUpload.get(img) } : img)))
      const pages = stored.flatMap((s) => (s.page != null ? [s.page] : []))
      toast.success(`Saved to writing as ${pageList(pages)}`)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSavingPages(false)
    }
  }
  const [preparing, setPreparing] = useState(false)
  // A file is being dragged over the window: the composer lights up as the target.
  const [dragging, setDragging] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const autoGrow = useCallback(() => {
    const el = textareaRef.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = `${Math.min(el.scrollHeight, 120)}px`
    }
  }, [])

  // Images and text files, sorted by type: an image is scaled down to send,
  // anything else is read as text (and refused if it isn't).
  const attach = useCallback(async (picked: File[]): Promise<void> => {
    if (!picked.length) return
    setPreparing(true)
    try {
      const pictures = picked.filter((f) => isImage(f.type))
      const texts = picked.filter((f) => !isImage(f.type))
      const room = MAX_ATTACHMENTS - images.length
      if (pictures.length > room) toast.error(`Up to ${MAX_ATTACHMENTS} images per message`)
      const ready: ImageUpload[] = []
      for (const f of pictures.slice(0, Math.max(room, 0))) {
        try {
          ready.push(await prepareImage(f))
        } catch (err) {
          toast.error((err as Error).message)
        }
      }
      if (ready.length) setImages((prev) => [...prev, ...ready])

      const fileRoom = MAX_FILES_PER_MESSAGE - files.length
      if (texts.length > fileRoom) toast.error(`Up to ${MAX_FILES_PER_MESSAGE} files per message`)
      let total = files.reduce((n, f) => n + f.text.length, 0)
      const read: MessageFile[] = []
      for (const f of texts.slice(0, Math.max(fileRoom, 0))) {
        try {
          const file = await readTextFile(f)
          if (total + file.text.length > MAX_FILES_TOTAL_CHARS) {
            toast.error(`${file.name} doesn't fit: one message's files can come to ${charCount(MAX_FILES_TOTAL_CHARS)}`)
            continue
          }
          total += file.text.length
          read.push(file)
        } catch (err) {
          toast.error((err as Error).message)
        }
      }
      if (read.length) setFiles((prev) => [...prev, ...read])
    } finally {
      setPreparing(false)
    }
  }, [images.length, files])

  // Drop anywhere in the window: a screenshot dragged from the desktop
  // shouldn't have to land on the message box exactly. Without
  // preventDefault on dragover the browser refuses the drop (and would
  // open the image as a page instead); dragleave to outside the window
  // (relatedTarget null) clears the highlight.
  useEffect(() => {
    if (disabled) return
    const over = (e: DragEvent): void => {
      if (!carriesFiles(e.dataTransfer?.items)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      setDragging(true)
    }
    const leave = (e: DragEvent): void => { if (e.relatedTarget == null) setDragging(false) }
    const drop = (e: DragEvent): void => {
      const dropped = filesIn(e.dataTransfer?.items, isImage)
      setDragging(false)
      if (!dropped.length) return
      e.preventDefault()
      void attach(dropped)
    }
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [attach, disabled])

  const handleSubmit = (e: React.FormEvent | React.KeyboardEvent) => {
    e.preventDefault()
    const trimmed = text.trim()
    if ((!trimmed && !images.length && !files.length) || disabled || preparing || savingPages) return
    const sendImages = unsaved.length ? unsaved.map(({ name, mime, dataUrl }) => ({ name, mime, dataUrl })) : undefined
    const sendFiles = files.length ? files : undefined
    const saved = images.flatMap((img) => (img.saved ? [img.saved] : []))
    if (saved.length) onSend(trimmed, sendImages, sendFiles, saved)
    else onSend(trimmed, sendImages, sendFiles)
    setText('')
    setImages([])
    setFiles([])
    if (textareaRef.current) textareaRef.current.style.height = 'auto'
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSubmit(e)
    }
  }

  // A screenshot pasted from the clipboard is the common case on a Mac, and
  // a file copied in the Finder pastes as one; text pastes go through untouched.
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = filesIn(e.clipboardData?.items, isImage, true)
    if (!pasted.length) return
    e.preventDefault()
    void attach(pasted)
  }

  const canSend = !disabled && !preparing && !savingPages && (text.trim().length > 0 || images.length > 0 || files.length > 0)

  return (
    <form className={`composer${dragging ? ' dragging' : ''}`} onSubmit={handleSubmit}>
      {/* The chips get a row of their own, above the message box: five of
          them beside it left a phone a sliver to type in. */}
      <div className="composer-chips">
      {onOpenReasoning && (
        <button
          type="button"
          className="reasoning-chip effort-chip"
          onClick={onOpenReasoning}
          aria-label={`Reasoning effort: ${reasoningLabel}`}
        >
          <Gauge size={14} aria-hidden="true" />
          <span>{reasoningLabel}</span>
        </button>
      )}
      {onToggleTemporary && temporaryOn && (
        // Only while on: a chat that isn't being saved must say so in the
        // row. Turning it on, and off again, is in the More menu.
        <button
          type="button"
          className="reasoning-chip temporary-chip on"
          onClick={onToggleTemporary}
          aria-pressed
          aria-label="Temporary chat -- nothing is being saved"
          title="Temporary -- nothing is being saved. Tap to save normally."
        >
          <Ghost size={14} aria-hidden="true" fill="currentColor" />
        </button>
      )}
      {onOpenFolderPicker && (
        <button
          type="button"
          className="reasoning-chip folder-chip"
          onClick={onOpenFolderPicker}
          aria-label={`Folder: ${folderLabel}`}
        >
          <Folder size={14} aria-hidden="true" />
          <span>{folderLabel}</span>
        </button>
      )}
      {onToggleMemory && (
        <button
          type="button"
          className={`reasoning-chip memory-chip${memoryActive ? ' on' : ''}`}
          onClick={onToggleMemory}
          disabled={writingOn}
          aria-pressed={memoryActive}
          aria-label={writingOn ? 'Memory is off while the writing archive is on' : memoryOn ? 'Memory on for this chat' : 'Memory off for this chat'}
          title={writingOn ? 'Memory and web research are off while the writing archive is on' : memoryOn ? 'Memory on -- tap to turn off for this chat' : 'Memory off -- tap to turn on for this chat'}
        >
          {/* Filled when on, outline when off -- a second cue alongside color,
              so on/off doesn't come down to spotting a shade of green. */}
          <Brain size={14} aria-hidden="true" fill={memoryActive ? 'currentColor' : 'none'} />
        </button>
      )}
      {onToggleWriting && (
        <button
          type="button"
          className={`reasoning-chip writing-chip${writingOn ? ' on' : ''}`}
          onClick={onToggleWriting}
          aria-pressed={writingOn}
          aria-label={writingOn ? 'Writing archive on for this chat' : 'Writing archive off for this chat'}
          title={writingOn ? 'Writing archive on (and nothing else) -- tap to turn off for this chat' : 'Writing archive off -- tap to turn on, to save and work with typed pages; web research and memory are off meanwhile'}
        >
          {/* Filled when on, like the brain: on/off isn't left to color alone. */}
          <PenLine size={14} aria-hidden="true" fill={writingOn ? 'currentColor' : 'none'} />
        </button>
      )}
      {onDeleteChat && (
        <button type="button" className="reasoning-chip delete-chip" onClick={onDeleteChat} aria-label="Delete this chat" title="Delete this chat (Undo is offered)">
          <Trash2 size={15} aria-hidden="true" />
        </button>
      )}
      {onCollapse && (
        <button type="button" className="reasoning-chip collapse-chip" onClick={onCollapse} aria-label="Hide message bar" title="Hide the message bar">
          <PanelBottomClose size={15} aria-hidden="true" />
        </button>
      )}
      {(onPickMemories || onToggleTemporary || onCopyChat || onDownloadChat) && (
        <span className="more-wrap" ref={moreRef}>
          <button
            type="button"
            className="reasoning-chip more-chip"
            onClick={() => setMoreOpen((v) => !v)}
            aria-expanded={moreOpen}
            aria-haspopup="menu"
            aria-label="More actions"
            title="Memories, temporary, export"
          >
            <Ellipsis size={15} aria-hidden="true" />
          </button>
          {moreOpen && (
            <div className="more-menu" role="menu" aria-label="More actions">
              {memoryActive && onPickMemories && (
                <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); onPickMemories() }}>
                  <ListChecks size={14} aria-hidden="true" /> Choose memories for this chat
                </button>
              )}
              {onToggleTemporary && (
                <button
                  type="button" role="menuitemcheckbox" aria-checked={temporaryOn}
                  onClick={() => { setMoreOpen(false); onToggleTemporary() }}
                  title={temporaryOn ? 'Temporary -- nothing is being saved. Choose to save normally.' : 'Nothing will be saved while this is on.'}
                >
                  <Ghost size={14} aria-hidden="true" fill={temporaryOn ? 'currentColor' : 'none'} /> Temporary chat{temporaryOn ? ' (on)' : ''}
                </button>
              )}
              {onCopyChat && (
                <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); onCopyChat() }}>
                  <Copy size={14} aria-hidden="true" /> Copy chat as Markdown
                </button>
              )}
              {onDownloadChat && (
                <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); onDownloadChat() }}>
                  <Download size={14} aria-hidden="true" /> Save chat as .md file
                </button>
              )}
            </div>
          )}
        </span>
      )}
      </div>
      <div className="composer-attachments" aria-label="Images and files to send">
        {images.map((img, i) => (
          <div key={`${img.name}-${i}`} className="attachment">
            <img src={img.dataUrl} alt={img.name} />
            {img.saved?.page != null && (
              <span className="page-badge" aria-label={`Saved as page ${img.saved.page}`}>p{img.saved.page}</span>
            )}
            <button
              type="button"
              className="remove"
              aria-label={`Remove ${img.name}`}
              onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        ))}
        {files.map((f, i) => (
          <div key={`${f.name}-${i}`} className="attachment file-attachment" title={f.name}>
            <FileText size={16} aria-hidden="true" />
            <span className="name">{f.name}</span>
            <span className="size">{charCount(f.text.length)}</span>
            <button
              type="button"
              className="remove"
              aria-label={`Remove ${f.name}`}
              onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
      {onSaveImages && images.length > 0 && (unsaved.length > 0 ? (
        <button type="button" className="save-writing-now" disabled={savingPages || preparing} onClick={() => void saveToWriting()}>
          <PenLine size={13} aria-hidden="true" />
          {savingPages ? 'Saving…' : `Save ${unsaved.length === 1 ? 'page' : `${unsaved.length} pages`} to writing`}
        </button>
      ) : (
        <div className="saved-writing-now" role="status">
          <Check size={13} aria-hidden="true" />
          Saved to writing as {pageList(savedPages)}
        </div>
      ))}
      <div className="composer-row">
        <input
          ref={fileRef}
          type="file"
          accept={[...ACCEPTED, ...TEXT_ACCEPT].join(',')}
          multiple
          hidden
          aria-label="Choose images or text files"
          onChange={(e) => { void attach(Array.from(e.target.files ?? [])); e.target.value = '' }}
        />
        <button
          type="button"
          className="attach-btn"
          aria-label="Add images or text files"
          title="Add images or text files (or paste or drop them)"
          disabled={disabled || preparing || (images.length >= MAX_ATTACHMENTS && files.length >= MAX_FILES_PER_MESSAGE)}
          onClick={() => fileRef.current?.click()}
        >
          <Paperclip size={18} aria-hidden="true" />
        </button>
        <textarea
          ref={textareaRef}
          className="composer-input"
          rows={1}
          placeholder={images.length || files.length ? `Say something about the ${images.length && !files.length ? 'image' : 'file'}, or just send` : 'Message'}
          autoComplete="off"
          value={text}
          onChange={(e) => { setText(e.target.value); autoGrow() }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
        />
        {busy && onStop ? (
          <button
            type="button"
            className="send-btn stop"
            onClick={onStop}
            aria-label="Stop generating"
          >
            <Square size={15} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="submit"
            className="send-btn"
            disabled={!canSend}
            aria-label="Send"
          >
            <ArrowUp size={18} aria-hidden="true" />
          </button>
        )}
      </div>
    </form>
  )
}
