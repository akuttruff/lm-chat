import { useCallback, useEffect, useState } from 'react'

/**
 * Settings' "Models in memory": what LM Studio has loaded and how much of
 * the Mac it takes, with Eject and Load. The same component lives in
 * lm-chat, cairn, whetstone and orrery (server: lm-memory.ts); keep the
 * copies alike. Styles are the `lmm-` classes in each app's stylesheet.
 */

interface MemoryModel {
  key: string
  name: string
  sizeBytes: number
  loaded: boolean
  contexts: number[]
  loading: boolean
}

interface MemoryReport {
  models: MemoryModel[]
  totalBytes: number
  budgetBytes: number
  usedBytes: number
  errors: Record<string, string>
  error: string | null
}

/** Decimal, as LM Studio counts model sizes. */
const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(bytes >= 10e9 ? 0 : 1)} GB`
const ctxLabel = (n: number): string => (n >= 1024 ? `${Math.round(n / 1024)}K` : String(n))

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<MemoryReport> {
  const res = await fetch(path, method === 'GET'
    ? { method }
    : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
  const data = await res.json().catch(() => ({})) as Partial<MemoryReport> & { tooBig?: boolean }
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { tooBig: data.tooBig === true })
  return {
    models: data.models ?? [], totalBytes: data.totalBytes ?? 0, budgetBytes: data.budgetBytes ?? 0, usedBytes: data.usedBytes ?? 0,
    errors: data.errors ?? {}, error: data.error ?? null,
  }
}

export default function ModelMemory({ base = '/api/lm-memory', inUse = [] }: {
  base?: string
  /** Models this app is set to use, marked in the list. */
  inUse?: string[]
}) {
  const [report, setReport] = useState<MemoryReport | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [problem, setProblem] = useState<{ key: string; message: string; tooBig: boolean } | null>(null)

  const refresh = useCallback(() => call('GET', base).then(setReport).catch((err: Error) => setReport((r) => ({ ...(r ?? { models: [], totalBytes: 0, budgetBytes: 0, usedBytes: 0, errors: {} }), error: err.message }))), [base])

  useEffect(() => { void refresh() }, [refresh])
  // While something loads, and every so often otherwise: another app may eject or load too.
  const loading = report?.models.some((m) => m.loading) ?? false
  useEffect(() => {
    const id = setInterval(() => { void refresh() }, loading ? 2_000 : 15_000)
    return () => clearInterval(id)
  }, [loading, refresh])

  const act = async (action: 'load' | 'eject', key: string, force = false) => {
    setBusy(key)
    setProblem(null)
    try {
      setReport(await call('POST', `${base}/${action}`, { model: key, force }))
    } catch (err) {
      setProblem({ key, message: (err as Error).message, tooBig: (err as { tooBig?: boolean }).tooBig === true })
    } finally {
      setBusy(null)
    }
  }

  if (!report) return <div className="lmm"><div className="hint">Asking LM Studio…</div></div>
  if (report.error && !report.models.length) return <div className="lmm"><div className="hint bad">{report.error}</div></div>

  const pct = report.budgetBytes ? Math.min(100, (report.usedBytes / report.budgetBytes) * 100) : 0
  const over = report.usedBytes > report.budgetBytes
  return (
    <div className="lmm">
      <div className="lmm-meter" role="meter" aria-valuemin={0} aria-valuemax={report.budgetBytes} aria-valuenow={report.usedBytes} aria-label="Memory the loaded models take">
        <div className={`lmm-meter-fill${over ? ' over' : ''}`} style={{ width: `${pct}%` }} />
      </div>
      <div className={`hint${over ? ' bad' : ''}`}>
        About {gb(report.usedBytes)} of the {gb(report.budgetBytes)} this Mac can give models
        ({Math.round(report.totalBytes / 2 ** 30)} GB RAM, the rest kept for macOS and the apps).
      </div>
      <ul className="lmm-list">
        {report.models.map((m) => {
          const working = busy === m.key || m.loading
          const failed = report.errors[m.key]
          return (
            <li key={m.key} className={`lmm-row${m.loaded ? ' loaded' : ''}`}>
              <div className="lmm-main">
                <div className="lmm-name">
                  {m.name}
                  {inUse.includes(m.key) && <span className="lmm-tag">this app</span>}
                </div>
                <div className="lmm-sub">
                  {gb(m.sizeBytes)}
                  {m.loaded ? ` · loaded${m.contexts.length ? `, ${m.contexts.map(ctxLabel).join(' + ')} context` : ''}` : ''}
                  {m.loading ? ' · loading…' : ''}
                </div>
                {failed && !m.loading && <div className="hint bad">{failed}</div>}
                {problem?.key === m.key && (
                  <div className="hint bad">
                    {problem.message}{' '}
                    {problem.tooBig && (
                      <button type="button" className="lmm-link" onClick={() => void act('load', m.key, true)}>Load anyway</button>
                    )}
                  </div>
                )}
              </div>
              {m.loaded
                ? (
                  <button
                    type="button"
                    className="lmm-btn"
                    disabled={working}
                    onClick={() => {
                      if (window.confirm(`Eject ${m.name}? Anything answering on it in any app stops.`)) void act('eject', m.key)
                    }}
                  >
                    {busy === m.key ? 'Ejecting…' : 'Eject'}
                  </button>
                )
                : (
                  <button type="button" className="lmm-btn" disabled={working} onClick={() => void act('load', m.key)}>
                    {working ? 'Loading…' : 'Load'}
                  </button>
                )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
