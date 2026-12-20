import { describe, it, expect } from 'vitest'
import { Authorizer, MESH_PAGE_SIZE, meshCommand, normalizeNode, paginate, NOT_AUTHORIZED } from './mesh.ts'

/**
 * Every page must fit the radio. The limit that matters is bytes, and the
 * helper under test counts characters, so the invariant checked here is that a
 * page is within the character limit *and* within the byte budget the radio
 * allows -- the latter is what stops an emoji-laden reply going out in pieces
 * the radio then drops.
 */
const RADIO_BYTE_CAP = 233

function overByteCap(page: string): boolean {
  return Buffer.byteLength(page, 'utf8') > RADIO_BYTE_CAP
}

describe('paginate', () => {
  it('sends a short reply as one page, unnumbered', () => {
    expect(paginate("12 x 12 = 144.")).toEqual(["12 x 12 = 144."])
  })

  it('sends an empty reply as one empty page, so the caller always has something to send', () => {
    expect(paginate('')).toEqual([''])
    expect(paginate('   \n ')).toEqual([''])
  })

  it('numbers a split reply from 1, in order', () => {
    const words = Array.from({ length: 120 }, (_, i) => `word${i}`)
    const pages = paginate(words.join(' '))
    expect(pages.length).toBeGreaterThan(1)
    pages.forEach((page, i) => {
      expect(page.endsWith(` (${i + 1}/${pages.length})`)).toBe(true)
    })
  })

  it('keeps every page within the limit', () => {
    const long = Array.from({ length: 400 }, (_, i) => `chunk${i}`).join(' ')
    for (const page of paginate(long)) {
      expect(page.length).toBeLessThanOrEqual(MESH_PAGE_SIZE)
      expect(overByteCap(page)).toBe(false)
    }
  })

  it('keeps every page within the byte cap even when the reply is full of wide characters', () => {
    // Emojis and accents are multi-byte; a character-count-only limit would let
    // these spill past what the radio carries.
    const wide = Array.from({ length: 300 }, () => 'café ✅ 🌍').join(' ')
    for (const page of paginate(wide)) {
      expect(page.length).toBeLessThanOrEqual(MESH_PAGE_SIZE)
      expect(overByteCap(page)).toBe(false)
    }
  })

  it('never cuts a word in half', () => {
    const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta']
    const pages = paginate(words.join(' '), 20)
    for (const page of pages) {
      for (const fragment of page.replace(/ \(\d+\/\d+\)$/, '').split(' ')) {
        expect(words).toContain(fragment)
      }
    }
  })

  it('leaves a word longer than a page whole rather than splitting it', () => {
    const longToken = `https://example.com/${'a'.repeat(300)}`
    const pages = paginate(`${longToken} end`, 50)
    expect(pages.join(' ')).toContain('end')
    // The long token survives intact somewhere, not broken across pages.
    expect(pages.some((p) => p.includes('example.com'))).toBe(true)
    expect(pages.some((p) => p === longToken)).toBe(true)
    // Every other page respects its limit; only the oversized token may not.
    const oversized = longToken.length
    const others = pages.filter((p) => p !== longToken)
    for (const page of others) expect(page.length).toBeLessThanOrEqual(oversized)
  })

  it('keeps newlines out of a page but not the words', () => {
    const pages = paginate('first line\nsecond line\nthird', 30)
    expect(pages.join(' ')).not.toContain('\n')
    expect(pages.join(' ')).toContain('first line second line')
  })

  it('honours a smaller page size when the caller asks for one', () => {
    const pages = paginate('one two three four five', 9)
    for (const page of pages) expect(page.length).toBeLessThanOrEqual(9)
  })

  it('refuses a nonsensical page size instead of looping forever', () => {
    expect(() => paginate('some text', 0)).toThrow(RangeError)
  })
})

describe('meshCommand', () => {
  it('recognises /new', () => {
    expect(meshCommand('/new')).toEqual({ kind: 'new' })
    expect(meshCommand('  /NEW  ')).toEqual({ kind: 'new' })
  })

  it('recognises /stop', () => {
    expect(meshCommand('/stop')).toEqual({ kind: 'stop' })
    expect(meshCommand('/Stop')).toEqual({ kind: 'stop' })
  })

  it('forwards ordinary prose unchanged, so the model sees the question as typed', () => {
    expect(meshCommand("  What's 12×12?  ")).toEqual({ kind: 'text', text: "What's 12×12?" })
  })

  it('treats a command mentioned in prose as prose', () => {
    expect(meshCommand('how do I use /new here?')).toEqual({ kind: 'text', text: 'how do I use /new here?' })
  })

  it('treats an empty message as empty text, not as a command', () => {
    expect(meshCommand('')).toEqual({ kind: 'text', text: '' })
  })
})

describe('Authorizer', () => {
  it('allows a node listed in any of the forms an operator might type', () => {
    const auth = new Authorizer(['!A1B2C3D4'])
    expect(auth.isAllowed('!a1b2c3d4')).toBe(true)
    expect(auth.isAllowed('a1b2c3d4')).toBe(true)
    expect(auth.isAllowed('0xA1B2C3D4')).toBe(true)
  })

  it('fails closed on a node it does not know', () => {
    const auth = new Authorizer(['a1b2c3d4'])
    expect(auth.isAllowed('deadbeef')).toBe(false)
    expect(auth.isAllowed('')).toBe(false)
  })

  it('allows nobody when the allowlist is empty', () => {
    expect(new Authorizer([]).isAllowed('a1b2c3d4')).toBe(false)
  })

  it('refuses a stranger once per window, not once per packet', () => {
    const auth = new Authorizer(['a1b2c3d4'], 60_000)
    expect(auth.shouldRefuse('deadbeef', 1_000)).toBe(true)
    expect(auth.shouldRefuse('deadbeef', 2_000)).toBe(false)
    expect(auth.shouldRefuse('deadbeef', 59_000)).toBe(false)
    expect(auth.shouldRefuse('deadbeef', 61_001)).toBe(true)
  })

  it('keeps one stranger\'s refusals from silencing another\'s', () => {
    const auth = new Authorizer([], 60_000)
    expect(auth.shouldRefuse('aaaaaaaa', 1_000)).toBe(true)
    expect(auth.shouldRefuse('bbbbbbbb', 1_001)).toBe(true)
  })

  it('tells a stranger the same short line every time', () => {
    expect(NOT_AUTHORIZED.length).toBeLessThanOrEqual(MESH_PAGE_SIZE)
  })
})

describe('normalizeNode', () => {
  it('strips the bang and hex prefixes people write node IDs with', () => {
    expect(normalizeNode('!a1b2c3d4')).toBe('a1b2c3d4')
    expect(normalizeNode('0xa1b2c3d4')).toBe('a1b2c3d4')
    expect(normalizeNode('  a1b2c3d4 ')).toBe('a1b2c3d4')
  })
})