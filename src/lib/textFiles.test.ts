import { describe, it, expect } from 'vitest'
import {
  MAX_FILE_CHARS, MAX_FILES_PER_MESSAGE, carriesFiles, charCount, cleanFileName, fileBlock, fileUploads, filesIn, readTextFile,
} from './textFiles.ts'

const file = (name: string, content: string | Uint8Array<ArrayBuffer>, type = 'text/plain'): File =>
  new File([content], name, { type })
const isImage = (type: string): boolean => type.startsWith('image/')
const item = (kind: string, type: string, f: File | null = null) => ({ kind, type, getAsFile: () => f })
const items = (list: ReturnType<typeof item>[]) => list as unknown as DataTransferItemList

describe('readTextFile', () => {
  it('reads a text file whatever its extension, without a byte-order mark', async () => {
    expect(await readTextFile(file('notes.md', '# Hi\n'))).toEqual({ name: 'notes.md', text: '# Hi\n' })
    expect(await readTextFile(file('Makefile', '\ufeffall:\n', ''))).toEqual({ name: 'Makefile', text: 'all:\n' })
  })

  it('refuses what is not UTF-8 text, or has NUL bytes', async () => {
    await expect(readTextFile(file('a.pdf', new Uint8Array([0x25, 0x50, 0xff, 0xfe]), 'application/pdf'))).rejects.toThrow(/isn't a text file/)
    await expect(readTextFile(file('a.bin', new Uint8Array([0x61, 0x00, 0x62]), ''))).rejects.toThrow(/isn't a text file/)
  })

  it('refuses an empty file and one over the limit', async () => {
    await expect(readTextFile(file('empty.txt', '  \n'))).rejects.toThrow(/is empty/)
    await expect(readTextFile(file('big.txt', 'x'.repeat(MAX_FILE_CHARS + 1)))).rejects.toThrow(/too large/)
  })
})

describe('fileUploads', () => {
  it('takes files with a name and text, cleaning the name', () => {
    expect(fileUploads(undefined)).toEqual([])
    expect(fileUploads([{ name: 'dir/"a<b>".txt', text: 'hi' }])).toEqual([{ name: 'ab.txt', text: 'hi' }])
  })

  it('refuses the wrong shape, too many, too long, or binary', () => {
    expect(() => fileUploads('nope')).toThrow(/must be a list/)
    expect(() => fileUploads([{ name: 'a.txt' }])).toThrow(/needs a name and text/)
    expect(() => fileUploads(Array(MAX_FILES_PER_MESSAGE + 1).fill({ name: 'a.txt', text: 'x' }))).toThrow(/at most 20 files/)
    expect(() => fileUploads([{ name: 'a.txt', text: 'x'.repeat(MAX_FILE_CHARS + 1) }])).toThrow(/longer than/)
    expect(() => fileUploads(Array(3).fill({ name: 'a.txt', text: 'x'.repeat(MAX_FILE_CHARS) }))).toThrow(/come to more than/)
    expect(() => fileUploads([{ name: 'a.bin', text: 'a\u0000b' }])).toThrow(/not text/)
  })
})

describe('fileBlock', () => {
  it('wraps the text in a tag naming the file, without trailing blank lines', () => {
    expect(fileBlock({ name: 'a.txt', text: 'one\ntwo\n\n' })).toBe('<file name="a.txt">\none\ntwo\n</file>')
  })
})

describe('cleanFileName and charCount', () => {
  it('keeps a usable name, and sizes it for a chip', () => {
    expect(cleanFileName('C:\\Users\\me\\notes.txt')).toBe('notes.txt')
    expect(cleanFileName('"<>"')).toBe('file.txt')
    expect(charCount(999)).toBe('999 characters')
    expect(charCount(12_000)).toBe('12k characters')
    expect(charCount(12_345)).toBe('12.3k characters')
    expect(charCount(200_000)).toBe('200k characters')
  })
})

describe('carriesFiles and filesIn', () => {
  it('spots a file in a drag by kind alone, with no file to read yet', () => {
    expect(carriesFiles(items([item('file', '')]))).toBe(true)
    expect(carriesFiles(items([item('string', 'text/plain')]))).toBe(false)
    expect(carriesFiles(undefined)).toBe(false)
  })

  it('takes every dropped file, in order', () => {
    const dropped = items([
      item('string', 'text/plain'),
      item('file', 'image/png', file('a.png', 'x', 'image/png')),
      item('file', 'text/markdown', file('b.md', 'x', 'text/markdown')),
    ])
    expect(filesIn(dropped, isImage).map((f) => f.name)).toEqual(['a.png', 'b.md'])
    expect(filesIn(null, isImage)).toEqual([])
  })

  it('leaves a paste that carries text as text, apart from its images', () => {
    const pasted = items([
      item('string', 'text/plain'),
      item('file', 'image/png', file('a.png', 'x', 'image/png')),
      item('file', 'text/rtf', file('b.rtf', 'x', 'text/rtf')),
    ])
    expect(filesIn(pasted, isImage, true).map((f) => f.name)).toEqual(['a.png'])
    const finder = items([item('file', 'text/plain', file('c.txt', 'x'))])
    expect(filesIn(finder, isImage, true).map((f) => f.name)).toEqual(['c.txt'])
  })
})
