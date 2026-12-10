import os from 'node:os'

/**
 * Which models LM Studio holds in memory, and ejecting or loading them, so a
 * fourth model never goes in on top of three and pushes the Mac into swap
 * (2026-11-01: 105 GB loaded in 128 GB, swap nearly full).
 *
 * The same file lives in lm-chat, cairn, whetstone and orrery: keep the
 * copies alike. It needs only fetch and the LM Studio address and token.
 */

export interface LmTarget {
  /** LM Studio's address, e.g. http://127.0.0.1:1234. */
  base: string
  token?: string
  fetchImpl?: typeof fetch
}

export interface MemoryModel {
  key: string
  name: string
  /** On disk, which is close to what its weights take in memory. */
  sizeBytes: number
  loaded: boolean
  /** The context each loaded copy was given, for the list. */
  contexts: number[]
  /** Being loaded by this server right now. */
  loading: boolean
}

export interface MemoryReport {
  models: MemoryModel[]
  /** The Mac's RAM. */
  totalBytes: number
  /** What the models may take between them: the RAM less room for macOS and the apps. */
  budgetBytes: number
  /** An estimate for what's loaded: weights plus their working memory. */
  usedBytes: number
  /** The last load that failed, by model, until it's tried again. */
  errors: Record<string, string>
}

/** Left for macOS, the browser and the apps. 105 GB of models in 128 GB was too many. */
export const RESERVE_BYTES = 28e9
/** A loaded model takes more than its weights: KV cache and buffers. */
export const OVERHEAD = 1.1
/** The context a model is loaded with when the app doesn't say: what lm-load gives the 27B. */
export const DEFAULT_CONTEXT = 131_072
/** The largest model off a cold disk. */
export const LOAD_TIMEOUT_MS = 10 * 60_000

interface LmModel {
  type?: string
  key?: string
  display_name?: string
  size_bytes?: number
  max_context_length?: number
  loaded_instances?: { id?: string; config?: { context_length?: number } }[]
}

const baseOf = (t: LmTarget): string => t.base.replace(/\/+$/, '')

async function lm(t: LmTarget, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = { ...(init.headers as Record<string, string> | undefined), ...(t.token?.trim() ? { Authorization: `Bearer ${t.token.trim()}` } : {}) }
  let res: Response
  try {
    res = await (t.fetchImpl ?? fetch)(`${baseOf(t)}${path}`, { ...init, headers })
  } catch (err) {
    if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') throw err
    throw new Error(`Couldn't reach LM Studio at ${baseOf(t)}. Is its server running?`)
  }
  if (res.status === 401 || res.status === 403) throw new Error('LM Studio rejected the API token. Check it in Settings.')
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let message = text.slice(0, 300)
    try {
      const e = (JSON.parse(text) as { error?: { message?: string } | string }).error
      message = (typeof e === 'string' ? e : e?.message) || message
    } catch { /* not JSON */ }
    throw new Error(message || `LM Studio answered HTTP ${res.status}.`)
  }
  return res
}

async function llms(t: LmTarget): Promise<LmModel[]> {
  const res = await lm(t, '/api/v1/models', { signal: AbortSignal.timeout(5_000) })
  const data = await res.json() as { models?: LmModel[] }
  return (data.models ?? []).filter((m) => m.type === 'llm' && m.key)
}

const footprint = (m: { sizeBytes: number }): number => m.sizeBytes * OVERHEAD

export class ModelMemory {
  private loading = new Set<string>()
  private errors = new Map<string, string>()

  private target: () => LmTarget
  private totalBytes: number
  private timeoutMs: number

  constructor(target: () => LmTarget, totalBytes = os.totalmem(), timeoutMs = LOAD_TIMEOUT_MS) {
    this.target = target
    this.totalBytes = totalBytes
    this.timeoutMs = timeoutMs
  }

  get budgetBytes(): number {
    return Math.max(0, this.totalBytes - RESERVE_BYTES)
  }

  async report(): Promise<MemoryReport> {
    const models: MemoryModel[] = (await llms(this.target())).map((m) => ({
      key: m.key!,
      name: m.display_name || m.key!,
      sizeBytes: m.size_bytes ?? 0,
      loaded: Boolean(m.loaded_instances?.length),
      contexts: (m.loaded_instances ?? []).map((i) => i.config?.context_length ?? 0).filter((n) => n > 0),
      loading: this.loading.has(m.key!),
    }))
    // Loaded first, largest first: what's taking the memory is at the top.
    models.sort((a, b) => Number(b.loaded) - Number(a.loaded) || b.sizeBytes - a.sizeBytes || a.key.localeCompare(b.key))
    const usedBytes = models.filter((m) => m.loaded).reduce((n, m) => n + footprint(m) * Math.max(1, m.contexts.length), 0)
    return { models, totalBytes: this.totalBytes, budgetBytes: this.budgetBytes, usedBytes, errors: Object.fromEntries(this.errors) }
  }

  /** Unload every loaded copy of `key`. Anything mid-answer on it stops. */
  async eject(key: string): Promise<void> {
    const model = (await llms(this.target())).find((m) => m.key === key)
    if (!model) throw new Error(`LM Studio has no model ${key}.`)
    for (const inst of model.loaded_instances ?? []) {
      if (!inst.id) continue
      await lm(this.target(), '/api/v1/models/unload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance_id: inst.id }),
        signal: AbortSignal.timeout(60_000),
      })
    }
    this.errors.delete(key)
  }

  /**
   * Start loading `key`, refusing when it wouldn't fit beside what's loaded
   * unless `force`. Returns once the load has started; `report` shows it
   * loading, then loaded, or the error.
   */
  async load(key: string, options: { contextLength?: number; force?: boolean } = {}): Promise<void> {
    const t = this.target()
    const all = await llms(t)
    const model = all.find((m) => m.key === key)
    if (!model) throw new Error(`LM Studio has no model ${key}.`)
    if (model.loaded_instances?.length || this.loading.has(key)) return
    if (!options.force) {
      const used = all.filter((m) => m.loaded_instances?.length)
        .reduce((n, m) => n + footprint({ sizeBytes: m.size_bytes ?? 0 }) * m.loaded_instances!.length, 0)
      const adding = footprint({ sizeBytes: model.size_bytes ?? 0 })
      if (used + adding > this.budgetBytes) {
        throw new TooBigError(
          `${model.display_name || key} needs about ${gb(adding)} and ${gb(used)} is already loaded, past the ${gb(this.budgetBytes)} this Mac can spare. Eject a model first, or load it anyway.`,
        )
      }
    }
    const ctx = Math.min(options.contextLength && options.contextLength > 0 ? options.contextLength : DEFAULT_CONTEXT, model.max_context_length || Infinity)
    this.loading.add(key)
    this.errors.delete(key)
    void lm(t, '/api/v1/models/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: key, context_length: ctx }),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({})) as { error?: { message?: string } }
        if (data.error) this.errors.set(key, data.error.message || 'LM Studio could not load it.')
      })
      .catch(async (err: Error) => {
        // Node's fetch stops waiting for headers after five minutes while LM Studio carries on: it may have finished.
        const done = await llms(t).then((ms) => ms.some((m) => m.key === key && m.loaded_instances?.length)).catch(() => false)
        if (!done) this.errors.set(key, err.name === 'TimeoutError' ? `It took more than ${Math.round(this.timeoutMs / 60_000)} minutes to load.` : err.message)
      })
      .finally(() => this.loading.delete(key))
  }
}

/** A load refused because it wouldn't fit; the page offers "load anyway". */
export class TooBigError extends Error {
  readonly tooBig = true
}

export const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(bytes >= 10e9 ? 0 : 1)} GB`
