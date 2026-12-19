/**
 * Web addresses in plain text, for the parts of a chat that aren't rendered
 * as Markdown (your own messages). Only what is plainly a link counts: an
 * address that starts with http:// or https://, or with www. -- not a bare
 * "notes.md" or "node.js", which would make false links of file names.
 */

export type Piece = { text: string; href?: string }

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+[^\s<>"'`]*/gi

/**
 * An address without the punctuation a sentence puts after it: "see
 * https://x.example/a." ends at "a". A closing bracket stays when the
 * address opened one, as Wikipedia's do: /wiki/Mercury_(planet).
 */
export function trimUrl(raw: string): string {
  let url = raw
  for (;;) {
    const last = url.at(-1)
    if (!last) return url
    if (/[.,;:!?'"*_~]/.test(last)) { url = url.slice(0, -1); continue }
    const pair = ({ ')': '(', ']': '[', '}': '{' } as Record<string, string>)[last]
    if (pair && url.split(pair).length <= url.split(last).length - 1) { url = url.slice(0, -1); continue }
    return url
  }
}

/** The text cut into plain runs and links, in order. */
export function linkPieces(text: string): Piece[] {
  const pieces: Piece[] = []
  let at = 0
  for (const m of text.matchAll(URL_PATTERN)) {
    const url = trimUrl(m[0])
    if (!url || /^(https?:\/\/|www\.)$/i.test(url)) continue
    if (m.index > at) pieces.push({ text: text.slice(at, m.index) })
    pieces.push({ text: url, href: /^www\./i.test(url) ? `https://${url}` : url })
    at = m.index + url.length
  }
  if (at < text.length) pieces.push({ text: text.slice(at) })
  return pieces
}

/** A lone address, as a model writes one in backticks, or null when the text is anything more. */
export function loneUrl(text: string): string | null {
  const t = text.trim()
  if (!t || /\s/.test(t)) return null
  const pieces = linkPieces(t)
  return pieces.length === 1 && pieces[0]!.href ? pieces[0]!.href : null
}
