import { describe, it, expect, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Composer from './Composer.tsx'

// jsdom has no canvas, so prepareImage sends files as they are; a PNG header is image enough.
const pngFile = (name = 'cat.png'): File => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' })

describe('images', () => {
  it('attaches a chosen image, shows it, and sends it with the text', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<Composer onSend={onSend} />)
    await user.upload(screen.getByLabelText('Choose images or text files'), pngFile())
    expect(await screen.findByRole('img', { name: 'cat.png' })).toHaveAttribute('src', expect.stringMatching(/^data:image\/png;base64,/))
    await user.type(screen.getByPlaceholderText(/about the image/), 'what is this')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).toHaveBeenCalledWith('what is this', [expect.objectContaining({ name: 'cat.png', mime: 'image/png' })], undefined)
    expect(screen.queryByRole('img')).not.toBeInTheDocument() // cleared with the text
  })

  it('sends an image on its own, and removes one before sending', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<Composer onSend={onSend} />)
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await user.upload(screen.getByLabelText('Choose images or text files'), [pngFile('a.png'), pngFile('b.png')])
    await screen.findByRole('img', { name: 'b.png' })
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Remove a.png' }))
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'b.png' })], undefined)
  })

  it('takes an image pasted into the message box', async () => {
    const user = userEvent.setup()
    render(<Composer onSend={vi.fn()} />)
    const box = screen.getByPlaceholderText('Message')
    await user.click(box)
    await user.paste({ getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => pngFile('shot.png') }] } as unknown as DataTransfer)
    expect(await screen.findByRole('img', { name: 'shot.png' })).toBeInTheDocument()
  })

  it('takes an image dropped anywhere in the window, lighting the box up while it hovers', async () => {
    const { container } = render(<Composer onSend={vi.fn()} />)
    // While dragging, the browser withholds the file: only kind and type are visible.
    const hovering = { items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }], dropEffect: 'none' }
    const over = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(over, 'dataTransfer', { value: hovering })
    act(() => { window.dispatchEvent(over) })
    expect(over.defaultPrevented).toBe(true) // the drop is allowed
    expect(container.querySelector('.composer')).toHaveClass('dragging')
    const dropping = { items: [{ kind: 'file', type: 'image/png', getAsFile: () => pngFile('shot.png') }] }
    const drop = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(drop, 'dataTransfer', { value: dropping })
    act(() => { window.dispatchEvent(drop) })
    expect(drop.defaultPrevented).toBe(true)
    expect(await screen.findByRole('img', { name: 'shot.png' })).toBeInTheDocument()
    expect(container.querySelector('.composer')).not.toHaveClass('dragging')
  })

  it('lets a drag of something other than an image pass through untouched', () => {
    render(<Composer onSend={vi.fn()} />)
    const over = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(over, 'dataTransfer', { value: { items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }] } })
    window.dispatchEvent(over)
    expect(over.defaultPrevented).toBe(false)
  })

  it('refuses a file that is neither an image nor text, and says so', async () => {
    const user = userEvent.setup()
    render(<Composer onSend={vi.fn()} />)
    await user.upload(screen.getByLabelText('Choose images or text files'), new File([new Uint8Array([0x25, 0xff, 0x00])], 'report.pdf', { type: 'application/pdf' }))
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.queryByText('report.pdf')).not.toBeInTheDocument()
  })
})

describe('text files', () => {
  it('reads a chosen text file, shows it by name and size, and sends its text', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<Composer onSend={onSend} />)
    await user.upload(screen.getByLabelText('Choose images or text files'), new File(['# Plan\nShip Friday.\n'], 'notes.md', { type: 'text/markdown' }))
    expect(await screen.findByText('notes.md')).toBeInTheDocument()
    expect(screen.getByText('20 characters')).toBeInTheDocument()
    await user.type(screen.getByPlaceholderText(/about the file/), 'when do we ship?')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).toHaveBeenCalledWith('when do we ship?', undefined, [{ name: 'notes.md', text: '# Plan\nShip Friday.\n' }])
    expect(screen.queryByText('notes.md')).not.toBeInTheDocument() // cleared with the text
  })

  it('sends a file on its own, and removes one before sending', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<Composer onSend={onSend} />)
    await user.upload(screen.getByLabelText('Choose images or text files'), [new File(['a'], 'a.txt', { type: 'text/plain' }), new File(['b'], 'b.txt', { type: 'text/plain' })])
    await screen.findByText('b.txt')
    await user.click(screen.getByRole('button', { name: 'Remove a.txt' }))
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).toHaveBeenCalledWith('', undefined, [{ name: 'b.txt', text: 'b' }])
  })

  it('takes a text file dropped anywhere in the window, even one the browser gives no type', async () => {
    render(<Composer onSend={vi.fn()} />)
    const over = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(over, 'dataTransfer', { value: { items: [{ kind: 'file', type: '', getAsFile: () => null }], dropEffect: 'none' } })
    act(() => { window.dispatchEvent(over) })
    expect(over.defaultPrevented).toBe(true)
    const drop = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(drop, 'dataTransfer', { value: { items: [{ kind: 'file', type: '', getAsFile: () => new File(['all:'], 'Makefile') }] } })
    act(() => { window.dispatchEvent(drop) })
    expect(await screen.findByText('Makefile')).toBeInTheDocument()
  })
})

describe('writing chip', () => {
  it('shows whether the writing archive is on for this chat, fills the pen when on, and toggles it', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    const { container, rerender } = render(<Composer onSend={vi.fn()} writingOn={false} onToggleWriting={onToggle} />)
    const chip = screen.getByRole('button', { name: 'Writing archive off for this chat' })
    expect(chip).toHaveAttribute('aria-pressed', 'false')
    expect(container.querySelector('.writing-chip svg')).toHaveAttribute('fill', 'none')
    await user.click(chip)
    expect(onToggle).toHaveBeenCalledTimes(1)
    rerender(<Composer onSend={vi.fn()} writingOn onToggleWriting={onToggle} />)
    expect(screen.getByRole('button', { name: 'Writing archive on for this chat' })).toHaveAttribute('aria-pressed', 'true')
    expect(container.querySelector('.writing-chip svg')).toHaveAttribute('fill', 'currentColor')
  })
})

describe('saving photos to writing before sending', () => {
  it('saves them on request, shows their pages, and sends them as saved', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    let finish: (saved: unknown) => void = () => {}
    const onSaveImages = vi.fn(() => new Promise((r) => { finish = r }))
    render(<Composer onSend={onSend} writingOn onToggleWriting={vi.fn()} onSaveImages={onSaveImages as never} />)
    await user.upload(screen.getByLabelText('Choose images or text files'), [pngFile('p1.png'), pngFile('p2.png')])
    await user.click(await screen.findByRole('button', { name: 'Save 2 pages to writing' }))
    expect(onSaveImages).toHaveBeenCalledWith([expect.objectContaining({ name: 'p1.png' }), expect.objectContaining({ name: 'p2.png' })])
    // Nothing can be sent while they're being saved.
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    const saved = [
      { id: 'i1', name: 'p1.png', mime: 'image/png', bytes: 3, page: 12 },
      { id: 'i2', name: 'p2.png', mime: 'image/png', bytes: 3, page: 13 },
    ]
    await act(async () => { finish(saved) })
    expect(await screen.findByRole('status')).toHaveTextContent('Saved to writing as pages 12 and 13')
    expect(screen.getByLabelText('Saved as page 12')).toHaveTextContent('p12')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).toHaveBeenCalledWith('', undefined, undefined, saved)
  })

  it('sends photos not saved as ordinary images, and offers nothing with the pen off', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<Composer onSend={onSend} onToggleWriting={vi.fn()} />)
    await user.upload(screen.getByLabelText('Choose images or text files'), pngFile('p1.png'))
    await screen.findByRole('img', { name: 'p1.png' })
    expect(screen.queryByRole('button', { name: /to writing$/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'p1.png' })], undefined)
  })

  it('keeps the photos unsaved, and says why, when saving fails', async () => {
    const user = userEvent.setup()
    render(<Composer onSend={vi.fn()} writingOn onToggleWriting={vi.fn()} onSaveImages={() => Promise.reject(new Error('No such chat.'))} />)
    await user.upload(screen.getByLabelText('Choose images or text files'), pngFile('p1.png'))
    await user.click(await screen.findByRole('button', { name: 'Save page to writing' }))
    expect(await screen.findByRole('button', { name: 'Save page to writing' })).toBeEnabled()
    expect(screen.queryByLabelText(/Saved as page/)).not.toBeInTheDocument()
  })
})

describe('writing chip and memory', () => {
  it('sets memory aside while the pen is on, and gives it back after', () => {
    const { rerender } = render(<Composer onSend={vi.fn()} memoryOn onToggleMemory={vi.fn()} writingOn onToggleWriting={vi.fn()} onPickMemories={vi.fn()} />)
    const brain = screen.getByRole('button', { name: 'Memory is off while the writing archive is on' })
    expect(brain).toBeDisabled()
    expect(brain).toHaveAttribute('aria-pressed', 'false')
    rerender(<Composer onSend={vi.fn()} memoryOn onToggleMemory={vi.fn()} writingOn={false} onToggleWriting={vi.fn()} onPickMemories={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Memory on for this chat' })).toBeEnabled()
  })
})

describe('memory chip', () => {
  it('shows whether memory is on for this chat, and toggles it', async () => {
    const user = userEvent.setup()
    const onToggleMemory = vi.fn()
    const { rerender } = render(<Composer onSend={vi.fn()} memoryOn={false} onToggleMemory={onToggleMemory} />)
    const chip = screen.getByRole('button', { name: 'Memory off for this chat' })
    expect(chip).toHaveAttribute('aria-pressed', 'false')
    await user.click(chip)
    expect(onToggleMemory).toHaveBeenCalledTimes(1)
    rerender(<Composer onSend={vi.fn()} memoryOn onToggleMemory={onToggleMemory} />)
    expect(screen.getByRole('button', { name: 'Memory on for this chat' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('fills the brain icon on, outlines it off, so on/off is not just a color', () => {
    const { container, rerender } = render(<Composer onSend={vi.fn()} memoryOn={false} onToggleMemory={vi.fn()} />)
    expect(container.querySelector('.memory-chip svg')).toHaveAttribute('fill', 'none')
    rerender(<Composer onSend={vi.fn()} memoryOn onToggleMemory={vi.fn()} />)
    expect(container.querySelector('.memory-chip svg')).toHaveAttribute('fill', 'currentColor')
  })

  it('is absent when there is no chat to set it on', () => {
    render(<Composer onSend={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /memory/i })).not.toBeInTheDocument()
  })
})

describe('memory picker chip', () => {
  it('stays absent with memory on if nothing wired it up', () => {
    render(<Composer onSend={vi.fn()} memoryOn onToggleMemory={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /choose which memories/i })).not.toBeInTheDocument()
  })
})

describe('temporary chip', () => {
  it('shows whether this chat is temporary, and toggles it', async () => {
    const user = userEvent.setup()
    const onToggleTemporary = vi.fn()
    const { rerender } = render(<Composer onSend={vi.fn()} temporaryOn={false} onToggleTemporary={onToggleTemporary} />)
    // Off: nothing in the row; the switch is in the More menu.
    expect(screen.queryByRole('button', { name: /nothing is being saved/i })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    const item = screen.getByRole('menuitemcheckbox', { name: /temporary chat/i })
    expect(item).toHaveAttribute('aria-checked', 'false')
    await user.click(item)
    expect(onToggleTemporary).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    // On: a chip in the row says so, and tapping it turns it back off.
    rerender(<Composer onSend={vi.fn()} temporaryOn onToggleTemporary={onToggleTemporary} />)
    const chip = screen.getByRole('button', { name: /nothing is being saved/i })
    expect(chip).toHaveAttribute('aria-pressed', 'true')
    await user.click(chip)
    expect(onToggleTemporary).toHaveBeenCalledTimes(2)
  })

  it('shows the filled ghost only while on, so a chat that is not being saved is always flagged', () => {
    const { container, rerender } = render(<Composer onSend={vi.fn()} temporaryOn={false} onToggleTemporary={vi.fn()} />)
    expect(container.querySelector('.temporary-chip')).toBeNull()
    rerender(<Composer onSend={vi.fn()} temporaryOn onToggleTemporary={vi.fn()} />)
    expect(container.querySelector('.temporary-chip svg')).toHaveAttribute('fill', 'currentColor')
  })

  it('is absent when there is no chat to set it on', () => {
    render(<Composer onSend={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /temporary/i })).not.toBeInTheDocument()
  })
})

describe('folder chip', () => {
  it('shows the chat\'s folder, or "Folder" when it has none, and opens the picker', async () => {
    const user = userEvent.setup()
    const onOpenFolderPicker = vi.fn()
    const { rerender } = render(<Composer onSend={vi.fn()} folderLabel="Folder" onOpenFolderPicker={onOpenFolderPicker} />)
    expect(screen.getByRole('button', { name: 'Folder: Folder' })).toHaveTextContent('Folder')

    rerender(<Composer onSend={vi.fn()} folderLabel="Astrology" onOpenFolderPicker={onOpenFolderPicker} />)
    const chip = screen.getByRole('button', { name: 'Folder: Astrology' })
    await user.click(chip)
    expect(onOpenFolderPicker).toHaveBeenCalledTimes(1)
  })

  it('is absent when there is no chat to file', () => {
    render(<Composer onSend={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /^Folder:/ })).not.toBeInTheDocument()
  })
})

describe('hiding the bar', () => {
  it('offers a collapse chip only when wired, and calls back', async () => {
    const user = userEvent.setup()
    const onCollapse = vi.fn()
    const { rerender } = render(<Composer onSend={vi.fn()} onCollapse={onCollapse} />)
    await user.click(screen.getByRole('button', { name: 'Hide message bar' }))
    expect(onCollapse).toHaveBeenCalled()
    rerender(<Composer onSend={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Hide message bar' })).not.toBeInTheDocument()
  })
})

describe('the More menu', () => {
  it('holds copy and save, each closing the menu when chosen; delete is a chip of its own', async () => {
    const user = userEvent.setup()
    const onCopyChat = vi.fn()
    const onDownloadChat = vi.fn()
    const onDeleteChat = vi.fn()
    render(<Composer onSend={vi.fn()} onCopyChat={onCopyChat} onDownloadChat={onDownloadChat} onDeleteChat={onDeleteChat} />)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Copy chat as Markdown' }))
    expect(onCopyChat).toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: 'Save chat as .md file' }))
    expect(onDownloadChat).toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: /delete/i })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Delete this chat' }))
    expect(onDeleteChat).toHaveBeenCalled()
  })

  it('closes on Escape and on a tap outside, and is absent when there is nothing to put in it', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Composer onSend={vi.fn()} onCopyChat={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    rerender(<Composer onSend={vi.fn()} onDeleteChat={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete this chat' })).toBeInTheDocument()
  })

  it('has no tool list in the menu: every chat gets the same tools', async () => {
    const user = userEvent.setup()
    render(<Composer onSend={vi.fn()} onPickMemories={vi.fn()} memoryOn />)
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: /tools/i })).not.toBeInTheDocument()
  })

  it('offers the memory picker only while memory is on', async () => {
    const user = userEvent.setup()
    const onPickMemories = vi.fn()
    const { rerender } = render(<Composer onSend={vi.fn()} memoryOn={false} onToggleMemory={vi.fn()} onPickMemories={onPickMemories} />)
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: /choose memories/i })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    rerender(<Composer onSend={vi.fn()} memoryOn onToggleMemory={vi.fn()} onPickMemories={onPickMemories} />)
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(screen.getByRole('menuitem', { name: /choose memories/i }))
    expect(onPickMemories).toHaveBeenCalled()
  })
})
