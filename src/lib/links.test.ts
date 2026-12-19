import { describe, expect, it } from 'vitest'
import { linkPieces, loneUrl, trimUrl } from './links'

describe('linkPieces', () => {
  it('finds http(s) and www. addresses, leaving the words around them', () => {
    expect(linkPieces('See https://example.com/a?b=1 and www.example.org.')).toEqual([
      { text: 'See ' },
      { text: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' },
      { text: ' and ' },
      { text: 'www.example.org', href: 'https://www.example.org' },
      { text: '.' },
    ])
  })

  it('leaves file names and bare words alone', () => {
    expect(linkPieces('open notes.md in node.js')).toEqual([{ text: 'open notes.md in node.js' }])
    expect(linkPieces('just https:// here')).toEqual([{ text: 'just https:// here' }])
  })

  it('keeps an address whole inside brackets and quotes', () => {
    expect(linkPieces('(see https://en.wikipedia.org/wiki/Mercury_(planet))')).toEqual([
      { text: '(see ' },
      { text: 'https://en.wikipedia.org/wiki/Mercury_(planet)', href: 'https://en.wikipedia.org/wiki/Mercury_(planet)' },
      { text: ')' },
    ])
    expect(linkPieces('"https://x.example/p"')[1]).toEqual({ text: 'https://x.example/p', href: 'https://x.example/p' })
  })
})

describe('trimUrl', () => {
  it('drops a sentence\'s punctuation from the end', () => {
    expect(trimUrl('https://x.example/a.')).toBe('https://x.example/a')
    expect(trimUrl('https://x.example/a),')).toBe('https://x.example/a')
    expect(trimUrl('https://x.example/a_(b)')).toBe('https://x.example/a_(b)')
  })
})

describe('loneUrl', () => {
  it('reads a lone address, and nothing more', () => {
    expect(loneUrl('https://x.example/docs')).toBe('https://x.example/docs')
    expect(loneUrl('www.x.example')).toBe('https://www.x.example')
    expect(loneUrl('npm i https://x.example')).toBeNull()
    expect(loneUrl('const a = 1')).toBeNull()
  })
})
