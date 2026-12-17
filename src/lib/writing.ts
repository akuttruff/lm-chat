/** A page saved to the writing archive, as POST /api/writing/pages answers (see server/writing.ts). */
export interface SavedPage {
  id: number
  added: boolean
  requeued: boolean
  status: 'queued' | 'transcribing' | 'unreviewed' | 'corrected' | 'failed'
}

/** "pages 12, 13 and 14": ids in the order saved. */
function pageList(ids: number[]): string {
  if (ids.length === 1) return `page ${ids[0]}`
  return `pages ${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`
}

/** The toast after saving a message's photos: what's new, and what was already there. */
export function savedMessage(pages: SavedPage[]): string {
  const fresh = pages.filter((p) => p.added || p.requeued).map((p) => p.id)
  const already = pages.filter((p) => !p.added && !p.requeued).map((p) => p.id)
  const parts: string[] = []
  if (fresh.length) parts.push(`Saved as ${pageList(fresh)}; transcribing in the background`)
  if (already.length) parts.push(`${fresh.length ? 'already saved' : 'Already saved'} as ${pageList(already)}`)
  return parts.join('; ')
}
