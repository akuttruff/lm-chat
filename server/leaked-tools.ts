import type { ReplyStats } from '../src/types.ts'

/**
 * Tool calls a model wrote out as text that LM Studio let through unrun.
 *
 * Qwen models call a tool by writing <tool_call>, then either
 * <function=name><parameter=key>value</parameter>…</function> or a JSON
 * {"name", "arguments"}, and LM Studio turns that into a call it runs.
 * With qwen4-35b-a3b it often does not (2026-12-10: a research call, the
 * whole reply, arrived as text), so the engine finds such calls here, hides
 * them from the reply, runs them itself (plugin-tools.ts) and has the model
 * carry on. The same fix lives in Orrery's server/model.ts.
 *
 * It also writes a JSON call between [TOOL_CALL] and [END_TOOL_CALL]
 * (2026-12-17: two read_page calls, the whole reply, in a writing chat), a
 * form LM Studio doesn't read at all; those are found the same way.
 */

export interface LeakedCall {
  name: string
  args: Record<string, unknown>
}

/** The ways a call written as text is opened and closed. */
const MARKERS: ReadonlyArray<readonly [open: string, close: string]> = [
  ['<tool_call>', '</tool_call>'],
  ['[TOOL_CALL]', '[END_TOOL_CALL]'],
]
const CALL_PATTERN = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)|\[TOOL_CALL\]([\s\S]*?)(?:\[END_TOOL_CALL\]|$)/g

/** A parameter's text as a value: JSON when it reads as JSON (a number, true, a list), the text otherwise. */
function paramValue(raw: string): unknown {
  const text = raw.trim()
  if (/^(-?\d+(\.\d+)?|true|false|null|\[[\s\S]*\]|\{[\s\S]*\})$/.test(text)) {
    try { return JSON.parse(text) } catch { /* text after all */ }
  }
  return text
}

/** The tool calls written into a reply as text, in order. */
export function leakedToolCalls(text: string): LeakedCall[] {
  const calls: LeakedCall[] = []
  for (const m of text.matchAll(CALL_PATTERN)) {
    const body = (m[1] ?? m[2]!).trim()
    const fn = body.match(/^<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/)
    if (fn) {
      const args: Record<string, unknown> = {}
      for (const p of fn[2]!.matchAll(/<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>/g)) args[p[1]!] = paramValue(p[2]!)
      calls.push({ name: fn[1]!, args })
      continue
    }
    try {
      const j = JSON.parse(body) as { name?: unknown; arguments?: unknown }
      const args = typeof j.arguments === 'string' ? JSON.parse(j.arguments) as unknown : j.arguments
      if (typeof j.name === 'string') calls.push({ name: j.name, args: args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {} })
    } catch { /* not a call */ }
  }
  return calls
}

/**
 * The reply as the reader sees it: tool calls written as text taken out,
 * and, while it is still coming (`done` false), any tail that may be the
 * start of one held back. It only ever grows as the text does, so it can be
 * streamed a piece at a time.
 */
export function visibleText(text: string, done: boolean): string {
  let out = ''
  let i = 0
  for (;;) {
    let next: { at: number; close: string } | null = null
    for (const [open, close] of MARKERS) {
      const at = text.indexOf(open, i)
      if (at >= 0 && (!next || at < next.at)) next = { at, close }
    }
    if (!next) break
    out += text.slice(i, next.at)
    const end = text.indexOf(next.close, next.at)
    if (end < 0) return out
    i = end + next.close.length
  }
  const rest = text.slice(i)
  if (done) return out + rest
  for (let k = Math.min(rest.length, Math.max(...MARKERS.map(([open]) => open.length)) - 1); k > 0; k--) {
    if (MARKERS.some(([open]) => open.startsWith(rest.slice(-k)))) return out + rest.slice(0, -k)
  }
  return out + rest
}

/** A tool's result as the next round reads it. */
export const toolResultText = (call: LeakedCall, ok: boolean, output: string): string =>
  `[Tool ${call.name}${Object.keys(call.args).length ? ` ${JSON.stringify(call.args)}` : ''} ${ok ? 'returned' : 'failed'}]\n${output.trim()}`

/**
 * The input for the round after tools were run for it: the turn's own input
 * unchanged, then every result so far in order, then the reply so far. The
 * start stays the same from round to round, so LM Studio reads only what is
 * new. An input of parts (with images) gets the rest as one more text part.
 */
export function continuationInput(input: unknown, results: string[], soFar: string): unknown {
  const rest = [
    'TOOL RESULTS for your reply (you called these; draw on them, and do not call them again with the same arguments):',
    ...results,
    soFar.trim()
      ? `YOUR REPLY SO FAR, which stops where you called the tools:\n${soFar.trim()}\n\nCarry on from where it stops, without repeating any of it.`
      : 'Now write your reply.',
  ].join('\n\n')
  if (Array.isArray(input)) return [...input, { type: 'text', content: rest }]
  return `${String(input)}\n\n${rest}`
}

/** The rounds' numbers as one: tokens added up, the speed over all of it, the wait before the first. */
export function mergeStats(all: ReplyStats[]): ReplyStats | null {
  if (all.length <= 1) return all[0] ?? null
  const out = all.reduce((n, s) => n + s.outputTokens, 0)
  const seconds = all.reduce((n, s) => n + (s.tokensPerSecond > 0 ? s.outputTokens / s.tokensPerSecond : 0), 0)
  const merged: ReplyStats = {
    inputTokens: all.reduce((n, s) => n + s.inputTokens, 0),
    outputTokens: out,
    reasoningTokens: all.reduce((n, s) => n + s.reasoningTokens, 0),
    tokensPerSecond: seconds > 0 ? Math.round((out / seconds) * 10) / 10 : all[0]!.tokensPerSecond,
    firstTokenSeconds: all[0]!.firstTokenSeconds,
  }
  if (all.at(-1)!.capped) merged.capped = true
  return merged
}
