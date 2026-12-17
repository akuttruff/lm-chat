import type { MessageFile } from '../types.ts'

/**
 * Text files sent with a message: read in the browser, sent as their text,
 * and given to the model in full on that turn (see server/request.ts).
 * Shared by the composer and the server, so both hold the same limits.
 */

/** As many files as one message carries. */
export const MAX_FILES_PER_MESSAGE = 20
/** One file's text: about 50,000 tokens, well inside a 131k context. */
export const MAX_FILE_CHARS = 200_000
/** All of one message's files together: still leaves room for the chat and the reply. */
export const MAX_FILES_TOTAL_CHARS = 400_000
/** A file's name, as kept and shown. */
const MAX_NAME_CHARS = 200

/** "12,345 characters" for a chip, rounded once it's large. */
export function charCount(n: number): string {
  if (n < 1000) return `${n} characters`
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k characters`
  return `${Math.round(n / 1000)}k characters`
}

/** A name safe to show and to put in the model's <file name="..."> tag. */
export function cleanFileName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const base = raw.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"<>]/g, '').trim().slice(0, MAX_NAME_CHARS)
  return base || 'file.txt'
}

/**
 * A file from the picker, a drop or a paste, read as text. Anything that
 * is valid UTF-8 without NUL bytes counts, whatever its extension (a
 * Makefile, a .env, a log); a PDF, Word file or image doesn't.
 */
export async function readTextFile(file: File): Promise<MessageFile> {
  const name = cleanFileName(file.name || 'file.txt')
  // UTF-8 is at most 4 bytes a character: anything larger is over the limit however it decodes.
  if (file.size > MAX_FILE_CHARS * 4) throw new Error(`${name} is too large (at most ${charCount(MAX_FILE_CHARS)})`)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  } catch {
    throw new Error(`${name} isn't a text file (LM Chat reads plain text, not PDF or Word)`)
  }
  if (text.includes('\u0000')) throw new Error(`${name} isn't a text file (LM Chat reads plain text, not PDF or Word)`)
  // A byte-order mark is an encoding marker, not part of the text.
  if (text.startsWith('﻿')) text = text.slice(1)
  if (text.length > MAX_FILE_CHARS) throw new Error(`${name} is too large (at most ${charCount(MAX_FILE_CHARS)})`)
  if (!text.trim()) throw new Error(`${name} is empty`)
  return { name, text }
}

/**
 * The files on a /turns request, checked for shape, count and size.
 * Throws with the reason, for a 400.
 */
export function fileUploads(raw: unknown): MessageFile[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw new Error('files must be a list')
  if (raw.length > MAX_FILES_PER_MESSAGE) throw new Error(`at most ${MAX_FILES_PER_MESSAGE} files per message`)
  let total = 0
  return raw.map((item, i): MessageFile => {
    const f = item as Partial<MessageFile> | null
    if (!f || typeof f.name !== 'string' || typeof f.text !== 'string') throw new Error(`file ${i + 1} needs a name and text`)
    if (f.text.includes('\u0000')) throw new Error(`file ${i + 1} is not text`)
    if (f.text.length > MAX_FILE_CHARS) throw new Error(`file ${i + 1} is longer than ${MAX_FILE_CHARS.toLocaleString('en-US')} characters`)
    total += f.text.length
    if (total > MAX_FILES_TOTAL_CHARS) throw new Error(`the files come to more than ${MAX_FILES_TOTAL_CHARS.toLocaleString('en-US')} characters`)
    return { name: cleanFileName(f.name), text: f.text }
  })
}

/** One file as the model reads it: its name, then its text, fenced by tags no ordinary text closes by accident. */
export function fileBlock(f: MessageFile): string {
  return `<file name="${f.name}">\n${f.text.replace(/\n+$/, '')}\n</file>`
}

/**
 * What the file picker offers besides images. Anything readable as text is
 * taken from a drop or a paste; the picker needs a list, so this one names
 * the usual plain-text formats.
 */
export const TEXT_ACCEPT = [
  'text/*', 'application/json', 'application/xml', 'application/x-yaml', 'application/toml',
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml', '.toml', '.ini', '.log',
  '.html', '.css', '.js', '.jsx', '.ts', '.tsx', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp',
  '.sh', '.zsh', '.sql', '.tex', '.srt', '.vtt', '.env',
]

/** Whether a drag carries files at all (their types are withheld until the drop, and a .md often has none). */
export function carriesFiles(items: DataTransferItemList | null | undefined): boolean {
  return Boolean(items && Array.from(items).some((item) => item.kind === 'file'))
}

/**
 * The files in a drop or paste, in order. A paste that also carries text
 * (a selection copied from a document, which some apps send with a picture
 * of itself) is left as text, apart from its images.
 */
export function filesIn(items: DataTransferItemList | null | undefined, isImage: (type: string) => boolean, paste = false): File[] {
  if (!items) return []
  const list = Array.from(items)
  const hasText = paste && list.some((item) => item.kind === 'string' && item.type === 'text/plain')
  const files: File[] = []
  for (const item of list) {
    if (item.kind !== 'file') continue
    const f = item.getAsFile()
    if (f && (!hasText || isImage(f.type))) files.push(f)
  }
  return files
}
