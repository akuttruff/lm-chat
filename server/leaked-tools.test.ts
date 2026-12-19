import { describe, expect, it } from 'vitest'
import { continuationInput, leakedToolCalls, mergeStats, toolResultText, visibleText } from './leaked-tools.ts'

/** What qwen4-35b-a3b sent on 2026-12-10, the whole reply, which LM Studio let through as text. */
export const LEAKED_RESEARCH = '<tool_call>\n<function=research>\n<parameter=query>\nmajor mathematics breakthroughs 2025 2026\n</parameter>\n<parameter=queries>\n["mathematics breakthrough 2025 new proof theorem", "recent math results 2026 millennium prize progress"]\n</parameter>\n<parameter=fetch_count>\n4\n</parameter>\n</function>\n</tool_call>'

/** What qwen4-35b-a3b sent on 2026-12-17 in a writing chat, the whole reply. */
const LEAKED_BRACKETS = '[TOOL_CALL]\n{"name": "read_page", "arguments": {"page_id": 1}}\n[END_TOOL_CALL]\n\n[TOOL_CALL]\n{"name": "read_page", "arguments": {"page_id": 3}}\n[END_TOOL_CALL]'

describe('leakedToolCalls', () => {
  it('reads Qwen\'s XML calls, lists and numbers included, and JSON calls', () => {
    expect(leakedToolCalls(LEAKED_RESEARCH)).toEqual([{
      name: 'research',
      args: { query: 'major mathematics breakthroughs 2025 2026', queries: ['mathematics breakthrough 2025 new proof theorem', 'recent math results 2026 millennium prize progress'], fetch_count: 4 },
    }])
    expect(leakedToolCalls('Saving.<tool_call>{"name": "remember", "arguments": "{\\"text\\": \\"likes tea\\"}"}</tool_call>')).toEqual([{ name: 'remember', args: { text: 'likes tea' } }])
    expect(leakedToolCalls('No calls here.')).toEqual([])
  })

  it('reads JSON calls between [TOOL_CALL] and [END_TOOL_CALL]', () => {
    expect(leakedToolCalls(LEAKED_BRACKETS)).toEqual([
      { name: 'read_page', args: { page_id: 1 } },
      { name: 'read_page', args: { page_id: 3 } },
    ])
  })
})

describe('visibleText', () => {
  it('takes calls out and holds back a tail that may start one', () => {
    expect(visibleText(LEAKED_RESEARCH, false)).toBe('')
    expect(visibleText('Looking.<tool_ca', false)).toBe('Looking.')
    expect(visibleText('Looking.<tool_ca', true)).toBe('Looking.<tool_ca')
    expect(visibleText(`A.${LEAKED_RESEARCH}B.`, false)).toBe('A.B.')
    expect(visibleText(LEAKED_BRACKETS, true)).toBe('\n\n')
    expect(visibleText('Reading.[TOOL_C', false)).toBe('Reading.')
    expect(visibleText('A list [1] stays.', false)).toBe('A list [1] stays.')
  })
})

describe('continuationInput', () => {
  const result = toolResultText({ name: 'research', args: { query: 'q' } }, true, 'Found it.')
  it('keeps the turn\'s input first, then the results, then the reply so far', () => {
    expect(result).toBe('[Tool research {"query":"q"} returned]\nFound it.')
    const next = String(continuationInput('Hi [Sent now]', [result], 'Let me look.'))
    expect(next.startsWith('Hi [Sent now]\n\nTOOL RESULTS')).toBe(true)
    expect(next).toContain(`${result}\n\nYOUR REPLY SO FAR, which stops where you called the tools:\nLet me look.`)
    expect(String(continuationInput('Hi', [result], ''))).toMatch(/Now write your reply\.$/)
  })
  it('adds a text part to an input with images', () => {
    const parts = [{ type: 'text', content: 'What is this?' }, { type: 'image', data_url: 'data:x' }]
    const next = continuationInput(parts, [result], '') as Record<string, string>[]
    expect(next.slice(0, 2)).toEqual(parts)
    expect(next[2]!.type).toBe('text')
    expect(next[2]!.content).toContain('Found it.')
  })
})

describe('mergeStats', () => {
  it('adds the rounds up', () => {
    expect(mergeStats([])).toBeNull()
    expect(mergeStats([
      { inputTokens: 1000, outputTokens: 100, reasoningTokens: 10, tokensPerSecond: 50, firstTokenSeconds: 3 },
      { inputTokens: 5000, outputTokens: 300, reasoningTokens: 0, tokensPerSecond: 40, firstTokenSeconds: 0.5, capped: true },
    ])).toEqual({ inputTokens: 6000, outputTokens: 400, reasoningTokens: 10, tokensPerSecond: 42.1, firstTokenSeconds: 3, capped: true })
  })
})
