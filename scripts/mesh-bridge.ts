/**
 * Bridges a Meshtastic radio to lm-chat: allowed nodes get answers from the
 * model, in pages short enough for a radio, logged in one shared conversation
 * the web app shows like any other.
 *
 *   MESH_NODES='!a1b2c3d4,!deadbeef' node --experimental-transform-types scripts/mesh-bridge.ts
 *
 * Nothing here listens on the network. The bridge opens two outbound
 * connections only: to the radio (MESH_RADIO, a TCP or serial endpoint on the
 * lm-chat host) and to lm-chat's own HTTP API over localhost. It binds no port
 * and proxies none, so it adds no new listening surface.
 *
 * Security, in the order it is enforced:
 *
 * 1. The private channel's PSK does the cryptography. The radio decrypts before
 *    the bridge ever sees a payload, so this code holds no channel key and
 *    cannot read a packet on a channel it was not given the key for. Keep the
 *    channel's key private and fresh; see the README.
 * 2. MESH_NODES is required and fail-closed. With no allowlist the bridge
 *    refuses to start rather than answering the whole mesh. The check happens
 *    before the text is read any further: a stranger's message never becomes a
 *    message in lm-chat and never reaches the model, so it costs no tokens.
 *    A stranger is told once per minute at most, so sweeping the channel does
 *    not flood the airtime with denials.
 * 3. LMCHAT_URL is refused unless it names a loopback host. The lm-chat API has
 *    no auth of its own, so the bridge must not be pointed at a remote one.
 */

import net from 'node:net'
import { Authorizer, NOT_AUTHORIZED, meshCommand, paginate } from '../server/mesh.ts'
import { LmChatClient, watchEvents, type BridgeIO } from '../server/mesh-client.ts'
import { encodeToRadio, formatNode, parseFrames, textPacket, type FromRadioFrame } from '../server/mesh-radio.ts'

/**
 * Configuration, read once at start-up and checked before any connection is
 * made. Kept as data so the checks can be tested without a radio or a server.
 */
export interface BridgeConfig {
  /** lm-chat's HTTP API. Must be a loopback host; see assertConfig. */
  lmchatUrl: string
  /** The radio: `tcp://host:port`, or a serial device path. */
  radio: string
  /** Channel index inbound packets must arrive on. */
  channel: number
  /** Node IDs allowed to talk, as typed in MESH_NODES. Empty means refuse. */
  nodes: string[]
}

/** Hosts a bridge may be pointed at. Anything else is a mistake or a proxy. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]'])

/**
 * Read the environment into a config, refusing what is not safe.
 *
 * Throws rather than defaulting when the allowlist is missing: an unset
 * MESH_NODES must not quietly become "everybody", and an empty list means the
 * same thing as an unset one.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const nodes = (env.MESH_NODES ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter((n) => n !== '')
  if (nodes.length === 0) {
    throw new Error(
      'MESH_NODES is required: list the node IDs allowed to use the bridge, ' +
      'for example MESH_NODES="!a1b2c3d4,!deadbeef". The bridge refuses to ' +
      'start without an allowlist rather than answering the whole mesh.',
    )
  }

  const lmchatUrl = (env.LMCHAT_URL ?? 'http://127.0.0.1:8010').trim()
  assertLoopback(lmchatUrl)

  const channel = Number.parseInt(env.MESH_CHANNEL ?? '0', 10)
  if (!Number.isInteger(channel) || channel < 0 || channel > 7) {
    throw new Error(`MESH_CHANNEL must be a channel index 0-7, got ${env.MESH_CHANNEL}`)
  }

  return {
    lmchatUrl,
    radio: (env.MESH_RADIO ?? 'tcp://127.0.0.1:4403').trim(),
    channel,
    nodes,
  }
}

/**
 * Refuse an lm-chat URL that is not on this machine.
 *
 * The API is unauthenticated by design -- it trusts being on the box -- so a
 * bridge pointed at a reachable host would be a way to drive someone else's
 * chat, and one pointed at a loopback address is the only safe reading.
 */
export function assertLoopback(url: string): void {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    throw new Error(`LMCHAT_URL is not a URL: ${url}`)
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `LMCHAT_URL must name this machine (${[...LOOPBACK_HOSTS].join(', ')}), got ${host}. ` +
      'The lm-chat API has no authentication of its own; the bridge only speaks to it over localhost.',
    )
  }
}

/**
 * The bridge's whole behaviour on one inbound packet, with the I/O behind the
 * BridgeIO interface in ../server/mesh-client.ts so it can be driven without a
 * radio or a running server.
 */

export class MeshBridge {
  private readonly authorizer: Authorizer
  private readonly myNode = { num: 0 }
  private packetId = 1
  /** Nodes seen talking, for the log line the operator watches. */
  private readonly seen = new Set<string>()

  constructor(private readonly config: BridgeConfig, private readonly io: BridgeIO) {
    this.authorizer = new Authorizer(config.nodes)
  }

  /** This node's own number, once the radio has told us. */
  get ownNodeNum(): number {
    return this.myNode.num
  }

  /**
   * Handle one message from the radio.
   *
   * The allowlist is the first thing that happens: an unknown sender's text is
   * never looked at, never stored and never sent to the model.
   */
  async handleFrame(frame: FromRadioFrame): Promise<void> {
    if (frame.kind === 'myNode') {
      this.myNode.num = frame.myNodeNum
      return
    }
    if (frame.kind !== 'packet') return

    const { from, text, channel } = frame.packet
    const sender = formatNode(from)

    if (!this.authorizer.isAllowed(sender)) {
      // One denial per window per stranger; the text is dropped on the floor.
      if (this.authorizer.shouldRefuse(sender)) {
        this.io.send(from, NOT_AUTHORIZED)
        console.log(`[mesh] refused ${sender}`)
      }
      return
    }

    // Only the configured channel is answered. A message on another channel is
    // ignored outright: the operator chose which channel this bridge serves, and
    // answering everywhere would make that choice meaningless.
    if (channel !== this.config.channel) {
      console.log(`[mesh] ignored ${sender} on channel ${channel}`)
      return
    }

    if (!this.seen.has(sender)) {
      this.seen.add(sender)
      console.log(`[mesh] ${sender} is authorized`)
    }

    const command = meshCommand(text)
    if (command.kind === 'new') {
      await this.io.newConversation()
      this.reply(from, 'Started a new conversation.')
      return
    }
    if (command.kind === 'stop') {
      this.io.stop()
      this.reply(from, 'Stopped.')
      return
    }
    if (command.text === '') return

    const answer = await this.io.ask(command.text)
    for (const page of paginate(answer)) this.reply(from, page)
  }

  /** Send one page to a node, as a radio packet. */
  private reply(node: number, text: string): void {
    this.io.send(node, text)
  }

  /** Encode a startConfig request: asks the radio for its node number. */
  startConfig(): Uint8Array {
    // Nonzero on purpose: protobuf omits a zero-valued field, and a zero here
    // would reach the radio as an empty message it ignores.
    return encodeToRadio({ payloadVariant: { case: 'wantConfigId', value: this.packetId++ } })
  }
}

/**
 * Open the radio. `tcp://host:port` for a radio with a network API, anything
 * else treated as a serial device path.
 */
export function openRadio(url: string): Promise<{ socket: net.Socket | NodeJS.ReadWriteStream; close(): void }> {
  const match = /^tcp:\/\/(.+):(\d+)$/.exec(url)
  if (match) {
    const host = match[1]!
    const port = Number.parseInt(match[2]!, 10)
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port })
      socket.once('connect', () => resolve({ socket, close: () => socket.destroy() }))
      socket.once('error', (err: Error) => reject(new Error(`cannot reach the radio at ${url}: ${err.message}`)))
    })
  }
  // A serial device is not opened here: it needs a serial library this bridge
  // deliberately does not depend on. Point MESH_RADIO at a TCP endpoint, or at
  // a serial-to-TCP relay such as `socat` on the same host.
  throw new Error(
    `MESH_RADIO must be a tcp:// URL (for example tcp://127.0.0.1:4403), got ${url}. ` +
    'For a USB radio, relay its serial port to TCP on this host first.',
  )
}

/**
 * A packet id for what the bridge sends. Meshtastic ids are unique per sender so
 * a node can tell a retransmission from a new message.
 */
let packetCounter = 0
function nextPacketId(): number {
  return ++packetCounter
}

/**
 * Run the bridge. Only called when this file is the entry point, so importing
 * it in a test does not open a socket.
 */
async function main(): Promise<void> {
  const config = readConfig()
  console.log(`[mesh] lm-chat at ${config.lmchatUrl}, channel ${config.channel}, ${config.nodes.length} node(s) allowed`)

  const { socket, close } = await openRadio(config.radio)
  const client = new LmChatClient(config.lmchatUrl)

  // The bridge talks to two things: the radio to answer a node, and lm-chat to
  // get the answer. Composed here so MeshBridge itself holds no sockets.
  const radio: BridgeIO = {
    send: (node, text) => { socket.write(Buffer.from(encodeToRadio({ payloadVariant: { case: 'packet', value: textPacket(text, node, nextPacketId()) } }))) },
    ask: (text) => client.ask(text),
    stop: () => client.stop(),
    newConversation: () => client.newConversation(),
    feed: (frame) => client.feed(frame),
  }
  const bridge = new MeshBridge(config, radio)

  // The event stream tells the client when a turn ends. Without it ask() would
  // wait for the timeout on every question.
  const stopWatching = watchEvents(config.lmchatUrl, (frame) => client.feed(frame))

  socket.on('data', (chunk: Buffer) => {
    const { outcomes } = parseFrames(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    for (const outcome of outcomes) {
      if (outcome.kind !== 'frame') continue
      void bridge.handleFrame(outcome.from).catch((err: Error) => console.log(`[mesh] turn failed: ${err.message}`))
    }
  })

  socket.write(Buffer.from(bridge.startConfig()))

  // A radio that goes away after connecting: say so and exit nonzero, so a
  // supervisor restarting the bridge knows it failed rather than succeeded.
  socket.on('error', (err: Error) => {
    console.error(`[mesh] the radio dropped: ${err.message}`)
    stopWatching()
    close()
    process.exit(1)
  })
  socket.on('close', () => {
    console.error('[mesh] the radio closed the connection')
    stopWatching()
    process.exit(1)
  })

  const quit = (): void => { stopWatching(); close(); process.exit(0) }
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: Error) => {
    console.error(`[mesh] ${err.message}`)
    process.exit(1)
  })
}
