import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'

/**
 * LM Studio's MCP plugins, run by this server: for a tool call the model
 * wrote as text and LM Studio did not run (leaked-tools.ts). Each plugin is
 * started as LM Studio starts it, from ~/.lmstudio/mcp.json, on first use,
 * and kept running for the next call.
 */

export const MCP_CONFIG_PATH = path.join(os.homedir(), '.lmstudio', 'mcp.json')

/** A deep-research call fetches pages; give it far longer than LM Studio's 60 seconds. */
export const TOOL_TIMEOUT_MS = 5 * 60_000

export interface ServerSpec {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
}

/** Runs a tool by name on whichever offered plugin has it: its text, and that plugin. Throws when none does, or the call fails. */
export type ToolRunner = (name: string, args: Record<string, unknown>, plugins: string[]) => Promise<{ output: string; plugin: string }>

/** A plugin's entry in mcp.json, by its plugin id (mcp/<name>), or null when it has none. */
export function readSpec(plugin: string, file = MCP_CONFIG_PATH): ServerSpec | null {
  const name = plugin.replace(/^mcp\//, '')
  try {
    const servers = (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, ServerSpec> }).mcpServers ?? {}
    const spec = servers[name]
    return spec && typeof spec.command === 'string' ? spec : null
  } catch {
    return null
  }
}

/** What this file needs of an MCP client: its tools, a call, and a way to stop it. */
export interface PluginClient {
  listTools: () => Promise<{ tools: { name: string }[] }>
  callTool: (params: { name: string; arguments: Record<string, unknown> }, resultSchema?: undefined, options?: { timeout?: number }) => Promise<unknown>
  close: () => Promise<void>
}

export type OpenPlugin = (plugin: string) => Promise<PluginClient>

/** Starts a plugin from its mcp.json entry, over stdio. */
export const openFromConfig = (file = MCP_CONFIG_PATH): OpenPlugin => async (plugin) => {
  const spec = readSpec(plugin, file)
  if (!spec) throw new Error(`${plugin} is not in ${file}`)
  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args ?? [],
    env: { ...getDefaultEnvironment(), ...(spec.env ?? {}) },
    cwd: spec.cwd,
    stderr: 'ignore',
  })
  const client = new Client({ name: 'lm-chat', version: '1.0.0' })
  await client.connect(transport)
  return client as unknown as PluginClient
}

/** The text of a tool's result: its text parts joined. Throws its text when the tool says it failed. */
function resultText(name: string, result: unknown): string {
  const r = result as { content?: { type: string; text?: string }[]; isError?: boolean }
  const text = (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n')
  if (r.isError) throw new Error(text || `${name} failed`)
  return text
}

export class PluginTools {
  private clients = new Map<string, Promise<PluginClient>>()
  private tools = new Map<string, Promise<Set<string>>>()

  constructor(private readonly open: OpenPlugin = openFromConfig(), private readonly timeoutMs = TOOL_TIMEOUT_MS) {}

  private client(plugin: string): Promise<PluginClient> {
    let c = this.clients.get(plugin)
    if (!c) {
      c = this.open(plugin)
      // A plugin that would not start is tried afresh next time.
      c.catch(() => { this.clients.delete(plugin); this.tools.delete(plugin) })
      this.clients.set(plugin, c)
    }
    return c
  }

  private toolsOf(plugin: string): Promise<Set<string>> {
    let t = this.tools.get(plugin)
    if (!t) {
      t = this.client(plugin).then(async (c) => new Set((await c.listTools()).tools.map((x) => x.name)))
      t.catch(() => this.tools.delete(plugin))
      this.tools.set(plugin, t)
    }
    return t
  }

  /** Forget a plugin's process, so the next call starts it again. */
  private async drop(plugin: string): Promise<void> {
    const c = this.clients.get(plugin)
    this.clients.delete(plugin)
    this.tools.delete(plugin)
    await c?.then((x) => x.close()).catch(() => { /* already gone */ })
  }

  run: ToolRunner = async (name, args, plugins) => {
    for (const plugin of plugins) {
      const has = await this.toolsOf(plugin).catch(() => null)
      if (!has?.has(name)) continue
      for (let attempt = 0; ; attempt++) {
        try {
          const client = await this.client(plugin)
          return { output: resultText(name, await client.callTool({ name, arguments: args }, undefined, { timeout: this.timeoutMs })), plugin }
        } catch (err) {
          // The process died under the call: start it again, once. Any other failure is the tool's.
          const lost = /closed|EPIPE|not connected|terminated/i.test((err as Error).message)
          if (attempt > 0 || !lost) throw err
          await this.drop(plugin)
        }
      }
    }
    throw new Error(`None of this chat's tools is called ${name}`)
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.keys()].map((p) => this.drop(p)))
  }
}
