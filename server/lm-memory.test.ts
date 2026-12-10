import { describe, expect, it, vi } from 'vitest'
import { ModelMemory, TooBigError } from './lm-memory.ts'

const GB = 1e9
const model = (key: string, gb: number, loaded: string[] = [], ctx = 131072) => ({
  type: 'llm', key, display_name: key.toUpperCase(), size_bytes: gb * GB, max_context_length: 262144,
  loaded_instances: loaded.map((id) => ({ id, config: { context_length: ctx } })),
})

/** A fake LM Studio: the models it has, and the load and unload calls it gets. */
function lmStudio(models: ReturnType<typeof model>[]) {
  const calls: { path: string; body: unknown; auth: string | undefined }[] = []
  let finishLoad: () => void = () => {}
  const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname
    const body = init.body ? JSON.parse(init.body as string) : undefined
    calls.push({ path, body, auth: (init.headers as Record<string, string>)?.Authorization })
    if (path === '/api/v1/models') return new Response(JSON.stringify({ models: [...models, { type: 'embedding', key: 'nomic' }] }))
    if (path === '/api/v1/models/unload') {
      for (const m of models) m.loaded_instances = m.loaded_instances.filter((i) => i.id !== body.instance_id)
      return new Response('{}')
    }
    if (path === '/api/v1/models/load') {
      await new Promise<void>((r) => { finishLoad = r })
      models.find((m) => m.key === body.model)!.loaded_instances.push({ id: body.model, config: { context_length: body.context_length } })
      return new Response('{}')
    }
    return new Response('{}', { status: 404 })
  })
  const memory = new ModelMemory(() => ({ base: 'http://lm:1234/', token: ' tok ', fetchImpl: fetchImpl as unknown as typeof fetch }), 128 * GB)
  return { memory, calls, finishLoad: () => finishLoad() }
}

describe('ModelMemory', () => {
  it('reports LLMs, loaded and largest first, with an estimate of what they take', async () => {
    const { memory, calls } = lmStudio([model('small', 6, ['small']), model('huge', 70), model('mid', 30, ['mid'])])
    const r = await memory.report()
    expect(r.models.map((m) => [m.key, m.loaded])).toEqual([['mid', true], ['small', true], ['huge', false]])
    expect(r.models[0]!.contexts).toEqual([131072])
    expect(r.usedBytes).toBeCloseTo(36 * GB * 1.1)
    expect(r.budgetBytes).toBe(100 * GB)
    expect(calls[0]!.auth).toBe('Bearer tok')
  })

  it('ejects every loaded copy of a model', async () => {
    const { memory, calls } = lmStudio([model('mid', 30, ['mid', 'mid:2'])])
    await memory.eject('mid')
    expect(calls.filter((c) => c.path.endsWith('/unload')).map((c) => c.body)).toEqual([{ instance_id: 'mid' }, { instance_id: 'mid:2' }])
    expect((await memory.report()).models[0]!.loaded).toBe(false)
  })

  it('refuses a load that would go past the budget, unless forced', async () => {
    const { memory, calls } = lmStudio([model('mid', 30, ['mid']), model('huge', 70)])
    await expect(memory.load('huge')).rejects.toBeInstanceOf(TooBigError)
    expect(calls.some((c) => c.path.endsWith('/load'))).toBe(false)
    await memory.load('huge', { force: true })
    expect(calls.find((c) => c.path.endsWith('/load'))!.body).toEqual({ model: 'huge', context_length: 131072 })
  })

  it('shows a model loading until LM Studio has it', async () => {
    const { memory, finishLoad } = lmStudio([model('mid', 30)])
    await memory.load('mid', { contextLength: 32768 })
    expect((await memory.report()).models[0]!.loading).toBe(true)
    // Asked again while loading: no second copy.
    await memory.load('mid')
    finishLoad()
    await vi.waitFor(async () => expect((await memory.report()).models[0]).toMatchObject({ loading: false, loaded: true, contexts: [32768] }))
  })

  it('names LM Studio when it is not running', async () => {
    const memory = new ModelMemory(() => ({ base: 'http://lm:1234', fetchImpl: (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch }))
    await expect(memory.report()).rejects.toThrow(/Couldn't reach LM Studio at http:\/\/lm:1234/)
  })
})
