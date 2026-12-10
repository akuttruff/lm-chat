import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ModelMemory from './ModelMemory.tsx'

// The same test lives beside ModelMemory.tsx in lm-chat, cairn, whetstone and orrery.

const GB = 1e9
const report = (loaded: boolean) => ({
  models: [
    { key: 'qwen/qwen3.8-27b', name: 'Qwen3.8 27B', sizeBytes: 29.5 * GB, loaded, contexts: loaded ? [131072] : [], loading: false },
    { key: 'qwen3.5-122b', name: 'Qwen3.5 122B', sizeBytes: 69.6 * GB, loaded: false, contexts: [], loading: false },
  ],
  totalBytes: 128 * 2 ** 30, budgetBytes: 100 * GB, usedBytes: loaded ? 32.5 * GB : 0, errors: {}, error: null,
})

const answer = (status: number, body: unknown) => Promise.resolve({ ok: status < 400, status, json: async () => body } as Response)

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('ModelMemory', () => {
  it('lists what LM Studio has, ejects a loaded model and loads one past the budget only when told to', async () => {
    const user = userEvent.setup()
    const sent: { url: string; body: unknown }[] = []
    let refused = false
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return answer(200, report(true))
      const body = JSON.parse(init.body as string) as { force?: boolean }
      sent.push({ url, body })
      if (url.endsWith('/load') && !body.force) { refused = true; return answer(409, { error: 'Qwen3.5 122B needs about 77 GB.', tooBig: true }) }
      return answer(200, report(false))
    }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<ModelMemory inUse={['qwen/qwen3.8-27b']} />)

    expect(await screen.findByText('Qwen3.8 27B')).toBeInTheDocument()
    expect(screen.getByText('this app')).toBeInTheDocument()
    expect(screen.getByText(/loaded, 128K context/)).toBeInTheDocument()
    expect(screen.getByText(/About 33 GB of the 100 GB/)).toHaveTextContent('128 GB RAM')

    await user.click(screen.getByRole('button', { name: 'Eject' }))
    await waitFor(() => expect(sent[0]).toEqual({ url: '/api/lm-memory/eject', body: { model: 'qwen/qwen3.8-27b', force: false } }))

    await user.click(screen.getAllByRole('button', { name: 'Load' }).at(-1)!)
    expect(await screen.findByText(/needs about 77 GB/)).toBeInTheDocument()
    expect(refused).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Load anyway' }))
    await waitFor(() => expect(sent.at(-1)).toEqual({ url: '/api/lm-memory/load', body: { model: 'qwen3.5-122b', force: true } }))
  })

  it('says why when LM Studio cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(() => answer(200, { models: [], error: "Couldn't reach LM Studio at http://127.0.0.1:1234. Is its server running?" })))
    render(<ModelMemory />)
    expect(await screen.findByText(/Couldn't reach LM Studio/)).toBeInTheDocument()
  })
})
