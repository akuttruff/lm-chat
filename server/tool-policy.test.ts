import { describe, expect, it } from 'vitest'
import { linksIn, pluginsFor, researchIntegration, yourLinks, RESEARCH_TOOLS } from './tool-policy.ts'

describe('tool policy', () => {
  it('finds the links in a message, without trailing punctuation', () => {
    expect(linksIn('See https://a.example/x, and (http://b.example/y?q=1). Also https://c.example/z!')).toEqual([
      'https://a.example/x', 'http://b.example/y?q=1', 'https://c.example/z',
    ])
    expect(linksIn('no links here')).toEqual([])
  })

  it('counts links written without https://, but not email addresses or version numbers', () => {
    expect(linksIn('my resume at www.amiekuttruff.com and example.org/cv.')).toEqual(['https://www.amiekuttruff.com', 'https://example.org/cv'])
    expect(linksIn('mail me@example.com about qwen3.5-9b, version 1.2.3')).toEqual([])
  })

  it('counts links from your earlier messages, not the replies', () => {
    const history = [
      { id: 1, role: 'user' as const, text: 'look at https://mine.example/a' },
      { id: 2, role: 'assistant' as const, text: 'also https://theirs.example/b' },
    ]
    expect(yourLinks('and https://mine.example/c', history)).toEqual(['https://mine.example/a', 'https://mine.example/c'])
  })

  it('offers fetch_page only with a link of yours', () => {
    expect(researchIntegration([]).allowed_tools).toEqual(RESEARCH_TOOLS)
    expect(researchIntegration(['https://x.example/']).allowed_tools).toContain('fetch_page')
  })

  it('runs a call only on plugins that offer it, and fetch_page only on your links', () => {
    const integrations = [researchIntegration(['https://x.example/']), { type: 'plugin' as const, id: 'mcp/lm-chat-memory' }]
    expect(pluginsFor({ name: 'research', args: {} }, integrations, [])).toEqual({ plugins: ['mcp/deep-research', 'mcp/lm-chat-memory'] })
    expect(pluginsFor({ name: 'fetch_page', args: { url: 'https://x.example/' } }, integrations, ['https://x.example/'])).toEqual({ plugins: ['mcp/deep-research', 'mcp/lm-chat-memory'] })
    expect(pluginsFor({ name: 'fetch_page', args: { url: 'https://evil.example/' } }, integrations, ['https://x.example/'])).toHaveProperty('refused')
    // Any page of a site you linked to, with or without www.
    expect(pluginsFor({ name: 'fetch_page', args: { url: 'https://x.example/about?tab=cv' } }, integrations, ['https://www.x.example'])).toHaveProperty('plugins')
    expect(pluginsFor({ name: 'fetch_page', args: { url: 'https://x.example.attacker.example/' } }, integrations, ['https://x.example'])).toHaveProperty('refused')
    expect(pluginsFor({ name: 'secret_tool', args: {} }, [researchIntegration([])], [])).toEqual({ refused: "secret_tool isn't offered in this chat." })
  })
})
