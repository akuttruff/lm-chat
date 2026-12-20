/**
 * Pure helpers for the Meshtastic bridge.
 *
 * A mesh reply has to fit in a single radio packet: most channels cap the
 * text payload near 233 bytes, and a page that spills is dropped by the radio
 * rather than truncated. So replies are split into short pages on word
 * boundaries and numbered, the way a paged pager would number them.
 *
 * This module deliberately does no I/O -- no radio, no HTTP -- so the bridge
 * stays the only place with side effects and the splitting rules can be tested
 * on their own.
 */

/**
 * Characters per page.
 *
 * 200 rather than the 233 the radio allows, because Meshtastic counts the
 * packet in bytes, not characters: a reply with accents, emoji or an em dash
 * spends two to four bytes each, and a 233-character page would go out over
 * the limit and be cut. 200 characters of mostly-ASCII text stays under the
 * cap with room for the "(k/n)" suffix.
 */
export const MESH_PAGE_SIZE = 200

/** What a text message from a node is asking the bridge to do. */
export type MeshCommand =
  /** Start a fresh conversation, dropping the current context. */
  | { kind: 'new' }
  /** Stop the reply in flight. */
  | { kind: 'stop' }
  /** Ordinary text: forward it to the model. */
  | { kind: 'text'; text: string }

/**
 * Split `text` into pages of at most `pageSize` characters.
 *
 * Pages break on spaces so no word is cut in half; a word longer than the
 * page limit stands alone on its own page and is left whole, because breaking
 * it would produce fragments that mean nothing on a small screen. The
 * "(k/n)" counter is included in the length, so a page plus its counter still
 * fits the limit.
 *
 * Returns a single empty-string page for empty input, so a caller always has
 * one page to send and never has to special-case the empty reply.
 */
export function paginate(text: string, pageSize: number = MESH_PAGE_SIZE): string[] {
  const trimmed = text.trim()
  if (trimmed === '') return ['']

  if (pageSize <= 0) throw new RangeError(`mesh page size must be positive, got ${pageSize}`)

  const words = trimmed.split(/\s+/)

  // The "(k/n)" counter is part of the page, but its width and the number of
  // pages it counts to both depend on how the text was packed -- and a tighter
  // reserve can change the packing, which changes the count. So pack, number,
  // re-pack with the now-known counter width, and repeat until numbering stops
  // changing the packing. It converges in a couple of passes for any real
  // reply; the cap is a backstop against a pathological ping-pong.
  let pages = packWords(words, pageSize, MESH_COUNTER_RESERVE)
  for (let pass = 0; pass < 8; pass++) {
    if (pages.length === 1) return pages
    const exact = counterWidth(pages.length)
    const repacked = packWords(words, pageSize, exact)
    if (repacked.length === pages.length) {
      pages = repacked
      break
    }
    pages = repacked
  }

  if (pages.length === 1) return pages

  const total = pages.length
  const numbered = pages.map((page, i) => `${page} (${i + 1}/${total})`)

  // Last resort: if the counter still overflows a page after re-packing, the
  // page held a single word longer than the whole budget allows. Send the
  // un-numbered page rather than emitting something over the radio cap.
  if (numbered.some((page) => byteLength(page) > pageSize)) return pages

  return numbered
}

/**
 * Greedily pack words into pages of at most `limit` bytes, allowing room for a
 * counter of `reserve` bytes on every page but the last.
 *
 * Measured in bytes rather than characters because that is what the radio
 * limits: a page of accented or emoji text is two to four bytes per character,
 * and a page that counts characters alone would go out over the cap and be cut
 * or dropped by the radio. A word too long to fit on any page is left whole on
 * a page of its own -- splitting it would produce fragments that mean nothing
 * on a small screen, and it is one page too many at worst.
 */
function packWords(words: string[], limit: number, reserve: number): string[] {
  const pages: string[] = []
  let current = ''

  for (const word of words) {
    const wordBytes = byteLength(word)

    if (wordBytes + reserve > limit) {
      if (current !== '') {
        pages.push(current)
        current = ''
      }
      pages.push(word)
      continue
    }

    const candidate = current === '' ? word : `${current} ${word}`
    if (current !== '' && byteLength(candidate) + reserve > limit) {
      pages.push(current)
      current = word
    } else {
      current = candidate
    }
  }

  if (current !== '') pages.push(current)
  return pages
}

/**
 * Bytes reserved for a reply split into `total` pages.
 *
 * The counter reads "(k/n)"; only its true width can be known once the page
 * count is, which is why packing runs twice for a multi-page reply.
 */
function counterWidth(total: number): number {
  return ` (${total}/${total})`.length
}

/** UTF-8 byte length, which is what a Meshtastic packet is capped in. */
function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Characters held back on every page for its "(k/n)" counter.
 *
 * Sized for the widest counter this bridge will produce -- a reply split into
 * at most 99 pages reads "(99/99)", four characters plus room to spare. A
 * longer reply than 99 pages means a reply of ~20 KB over a radio link, which
 * is not a conversation; the counter is allowed to run one character long
 * before it is treated as exact rather than reserving more of every page.
 */
const MESH_COUNTER_RESERVE = 8

/**
 * Work out what a node's message is asking for.
 *
 * Commands are matched exactly, after trimming and case-folding, so ordinary
 * prose that happens to mention "/new" is still ordinary prose. Anything that
 * is not a command comes back as `text` with the original spelling intact --
 * the model should see the question as the node typed it, not as this
 * function lower-cased it.
 */
export function meshCommand(text: string): MeshCommand {
  const normalized = text.trim().toLowerCase()
  if (normalized === '/new' || normalized === '/start') return { kind: 'new' }
  if (normalized === '/stop' || normalized === '/cancel') return { kind: 'stop' }
  return { kind: 'text', text: text.trim() }
}

/**
 * The fixed reply a node that is not on the allowlist gets.
 *
 * One short page, no pagination: it is a single line of text, and a stranger
 * should not be able to make the bridge spend work on a long reply.
 */
export const NOT_AUTHORIZED = 'Not authorized. Ask the operator to add your node to the allowlist.'

/**
 * Has this sender been told off already?
 *
 * A node that keeps sending gets one "not authorized" page per allowlist
 * refusal window, not one per packet. Without this a stranger sweeping the
 * channel floods the radio with denials and burns the very airtime the
 * authorized users are trying to use.
 */
export class Authorizer {
  private allowed = new Set<string>()
  private refused = new Map<string, number>()

  constructor(nodes: string[], private readonly windowMs: number = 60_000) {
    this.reset(nodes)
  }

  /** Replace the allowlist. Node IDs are compared as lower-case hex. */
  reset(nodes: string[]): void {
    this.allowed = new Set(nodes.map(normalizeNode))
    this.refused.clear()
  }

  /** Whether `node` is on the allowlist. Unknown formatting is never allowed. */
  isAllowed(node: string): boolean {
    return this.allowed.has(normalizeNode(node))
  }

  /**
   * Claim the right to send this node a denial now.
   *
   * Returns true the first time in a window and false for every packet after,
   * until the window passes.
   */
  shouldRefuse(node: string, now: number = Date.now()): boolean {
    const key = normalizeNode(node)
    const last = this.refused.get(key)
    if (last !== undefined && now - last < this.windowMs) return false
    this.refused.set(key, now)
    return true
  }
}

/**
 * Canonical form of a node ID.
 *
 * Meshtastic node IDs are written several ways -- `!a1b2c3d4`, `a1b2c3d4`,
 * and `0xa1b2c3d4` all name the same node -- and the allowlist in an env var
 * is typed by a person. Normalizing here means all three match one entry, and
 * an entry nobody typed consistently still works.
 */
export function normalizeNode(node: string): string {
  return node.trim().replace(/^(!|0x)/i, '').toLowerCase()
}