import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { PluginTools, readSpec, type PluginClient } from './plugin-tools.ts'

const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], isError })

/** Plugins that answer from memory; `dies` makes the first call to a plugin fail as a dead process does. */
function fakes(tools: Record<string, Record<string, (args: Record<string, unknown>) => string>>, dies = new Set<string>()) {
  const started: string[] = []
  const open = async (plugin: string): Promise<PluginClient> => {
    started.push(plugin)
    const own = tools[plugin]
    if (!own) throw new Error(`no ${plugin}`)
    return {
      listTools: async () => ({ tools: Object.keys(own).map((name) => ({ name })) }),
      callTool: async ({ name, arguments: args }) => {
        if (dies.delete(plugin)) throw new Error('Connection closed')
        try { return text(own[name]!(args)) } catch (e) { return text((e as Error).message, true) }
      },
      close: async () => {},
    }
  }
  return { open, started }
}

describe('PluginTools', () => {
  it('runs a call on the offered plugin that has the tool, starting each plugin once', async () => {
    const { open, started } = fakes({
      'mcp/deep-research': { research: (a) => `pages about ${String(a.query)}` },
      'mcp/lm-chat-memory': { remember: () => 'saved' },
    })
    const tools = new PluginTools(open)
    const both = ['mcp/deep-research', 'mcp/lm-chat-memory']
    expect(await tools.run('research', { query: 'proofs' }, both)).toEqual({ output: 'pages about proofs', plugin: 'mcp/deep-research' })
    expect(await tools.run('remember', {}, both)).toEqual({ output: 'saved', plugin: 'mcp/lm-chat-memory' })
    expect(await tools.run('research', { query: 'again' }, both)).toMatchObject({ output: 'pages about again' })
    expect(started).toEqual(['mcp/deep-research', 'mcp/lm-chat-memory'])
    // Only what the chat was offered: memory off means no remember.
    await expect(tools.run('remember', {}, ['mcp/deep-research'])).rejects.toThrow("None of this chat's tools is called remember")
  })

  it('reports a tool\'s own failure, and starts a dead plugin again once', async () => {
    const { open, started } = fakes({ 'mcp/deep-research': { research: () => { throw new Error('SearXNG is down') } } }, new Set(['mcp/deep-research']))
    const tools = new PluginTools(open)
    await expect(tools.run('research', {}, ['mcp/deep-research'])).rejects.toThrow('SearXNG is down')
    expect(started).toEqual(['mcp/deep-research', 'mcp/deep-research'])
  })

  it('reads a plugin\'s command from LM Studio\'s mcp.json', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lm-chat-mcp-')), 'mcp.json')
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'deep-research': { command: 'node', args: ['r.js'], env: { SEARXNG_URL: 'http://s' } } } }))
    expect(readSpec('mcp/deep-research', file)).toEqual({ command: 'node', args: ['r.js'], env: { SEARXNG_URL: 'http://s' } })
    expect(readSpec('mcp/missing', file)).toBeNull()
    expect(readSpec('mcp/x', path.join(path.dirname(file), 'none.json'))).toBeNull()
  })
})
