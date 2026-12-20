/**
 * A stand-in for lm-chat's HTTP API, for watching the bridge run without the
 * app: answers the handful of routes the bridge calls, and streams the event
 * frames it waits on. Replies with a long answer so paging is visible.
 *
 *   node scripts/mesh-fake-lmchat.mjs            # listens on 127.0.0.1:8011
 */
import http from 'node:http'

const port = Number.parseInt((process.argv.find((a) => a.startsWith('--port='))?.split('=')[1]) ?? '8011', 10)

const LONG = Array.from({ length: 120 }, (_, i) => `line ${i}: the mesh carries a short answer, so this is padding to make it page.`).join(' ')

let chatId = 'mesh-chat-1'
const chats = new Map([[chatId, []]])

http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`)

  if (req.method === 'GET' && url.pathname === '/api/chats') {
    return send(res, 200, { activeId: null, items: [{ id: chatId, name: 'Meshtastic', messageCount: 0 }] })
  }

  if (req.method === 'POST' && url.pathname === '/api/chats') {
    chatId = `mesh-chat-${Date.now()}`
    chats.set(chatId, [])
    return send(res, 200, { id: chatId, name: 'Meshtastic' })
  }

  if (req.method === 'POST' && /\/api\/chats\/[^/]+\/turns$/.test(url.pathname)) {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const { text } = JSON.parse(body || '{}')
      console.log(`[lm-chat] a turn: ${text}`)
      chats.get(chatId)?.push({ role: 'user', text })
      send(res, 202, { ok: true })

      // The reply, then the end-of-turn status the bridge waits for.
      setTimeout(() => {
        broadcast({
          type: 'status',
          payload: { conversationId: chatId, state: 'pending', text: 'thinking...', startedAt: Date.now() },
        })
      }, 50)
      setTimeout(() => {
        const messages = [{ role: 'assistant', text: LONG }]
        chats.get(chatId)?.push(...messages)
        broadcast({ type: 'tail', payload: { conversationId: chatId, base: 0, messages, meta: {} } })
        broadcast({ type: 'status', payload: { conversationId: chatId, state: '', text: '', startedAt: null } })
      }, 300)
    })
    return undefined
  }

  if (req.method === 'POST' && /\/api\/chats\/[^/]+\/stop$/.test(url.pathname)) {
    console.log('[lm-chat] a stop')
    return send(res, 200, { stopped: true })
  }

  if (req.method === 'PATCH') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      console.log(`[lm-chat] a patch: ${body}`)
      send(res, 200, JSON.parse(body || '{}'))
    })
    return undefined
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' })
    clients.add(res)
    req.on('close', () => clients.delete(res))
    return undefined
  }

  send(res, 404, { error: 'no such endpoint' })
}).listen(port, '127.0.0.1', () => console.log(`[lm-chat] listening on 127.0.0.1:${port}`))

const clients = new Set()
function broadcast(event) {
  const frame = `data: ${JSON.stringify(event)}\n\n`
  for (const res of clients) { try { res.write(frame) } catch { clients.delete(res) } }
}

function send(res, code, body) {
  const json = JSON.stringify(body)
  res.writeHead(code, { 'Content-Type': 'application/json' })
  res.end(json)
}
