/**
 * Framing and packet handling for the Meshtastic radio link, kept apart from
 * the sockets and HTTP so it can be driven without a radio or a server.
 *
 * Assumptions, from https://meshtastic.org/docs/development/device/client-api/
 * and confirmed against @meshtastic/protobufs 2.8.3:
 *
 * - The radio's firmware API is a stream (TCP 4403, or a serial port). Every
 *   message in either direction carries a four-byte header: START1 0x94,
 *   START2 0xc3, then the protobuf length as a big-endian uint16. Bytes without
 *   a valid header are the radio's debug console, not a message, and are
 *   skipped rather than treated as corruption.
 * - A frame longer than 512 bytes is declared corrupt by the firmware, so a
 *   longer length is discarded to resynchronise.
 * - Messages towards the radio are ToRadio; messages from it are FromRadio.
 *   Both are oneofs under `payloadVariant`, which @bufbuild/protobuf requires
 *   to be set as a nested `{ case, value }` -- the flattened form compiles and
 *   then silently drops the payload on the wire.
 * - Text in is a MeshPacket whose decoded Data has portnum TEXT_MESSAGE_APP.
 *   The radio has already decrypted it with the channel key: this bridge
 *   never sees, stores or handles keys, and cannot read a packet on a channel
 *   it holds no key for.
 */

import { Mesh, Portnums } from '@meshtastic/protobufs'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'

/** START1/START2, which also keep a frame from looking like ASCII text. */
export const FRAME_START1 = 0x94
export const FRAME_START2 = 0xc3

/** The firmware treats a longer frame as corrupted and resynchronises. */
export const MAX_FRAME_BYTES = 512

export const HEADER_BYTES = 4

/**
 * One frame off the wire, decoded, or the raw bytes that were not a frame.
 */
export type FrameOutcome =
  | { kind: 'frame'; from: FromRadioFrame; consumed: number }
  /** Bytes that are not a frame: the radio's debug console, or garbage. */
  | { kind: 'skip'; consumed: number }
  /** Not enough bytes yet -- ask for more before deciding. */
  | { kind: 'need' }

/**
 * A FromRadio message, narrowed to the cases the bridge cares about.
 *
 * `myNodeNum` arrives once at startConfig; a `packet` is traffic on the mesh.
 * Everything else (NodeInfo, Config, telemetry) is ignored: the bridge has no
 * use for the mesh's address book and should not hold a copy of it.
 */
export type FromRadioFrame =
  | { kind: 'myNode'; myNodeNum: number }
  | { kind: 'packet'; packet: MeshPacketSummary }
  | { kind: 'configComplete' }
  | { kind: 'other' }

/**
 * The part of a MeshPacket this bridge reads. Copying it here rather than
 * passing the protobuf through keeps the callers honest about not holding a
 * whole node database around.
 */
export interface MeshPacketSummary {
  /** Sender, as a number. Formatted with `formatNode` for display. */
  from: number
  /** Channel index the packet arrived on. */
  channel: number
  /** Port number, which says what the payload is. */
  portnum: number
  /** Text payload, already decrypted by the radio. */
  text: string
}

/**
 * Split one read buffer into frames.
 *
 * Consumed bytes are reported so the caller can drop exactly what it used and
 * keep the rest -- a frame can straddle two reads on TCP, and a radio that is
 * also printing debug text can put non-frame bytes in the middle of a batch.
 *
 * `depth` bounds how much of the buffer is scanned for a header in one call,
 * so a stream of garbage cannot make the scan quadratic.
 */
export function parseFrames(buf: Uint8Array, depth = MAX_FRAME_BYTES): { outcomes: FrameOutcome[]; consumed: number } {
  const outcomes: FrameOutcome[] = []
  let offset = 0
  let scanned = 0

  while (offset < buf.length) {
    if (buf[offset] !== FRAME_START1 || buf[offset + 1] !== FRAME_START2) {
      // Not a header. Skip this byte and keep looking; the firmware prints
      // such bytes as console text, so they are expected on a serial link.
      offset++
      scanned++
      if (scanned > depth) return { outcomes, consumed: offset }
      continue
    }

    if (buf.length - offset < HEADER_BYTES) return { outcomes, consumed: offset }

    const length = (buf[offset + 2] << 8) | buf[offset + 3]
    if (length > MAX_FRAME_BYTES) {
      // Declared corrupt: drop the header and resynchronise from the next byte.
      offset += 1
      scanned++
      continue
    }

    if (buf.length - offset - HEADER_BYTES < length) return { outcomes, consumed: offset }

    const body = buf.subarray(offset + HEADER_BYTES, offset + HEADER_BYTES + length)
    try {
      const frame = fromBinary(Mesh.FromRadioSchema, body)
      outcomes.push({ kind: 'frame', from: narrowFromRadio(frame), consumed: HEADER_BYTES + length })
    } catch {
      // A body that is not a valid FromRadio: drop the frame and carry on.
      outcomes.push({ kind: 'skip', consumed: HEADER_BYTES + length })
    }
    offset += HEADER_BYTES + length
  }

  return { outcomes, consumed: offset }
}

/** Narrow a decoded FromRadio to the few shapes the bridge acts on. */
export function narrowFromRadio(frame: Mesh.FromRadio): FromRadioFrame {
  const variant = frame.payloadVariant
  switch (variant.case) {
    case 'packet': {
      const packet = summarizePacket(variant.value)
      // A packet that is not readable text is still consumed; reporting it as
      // `other` stops the caller from treating silence as a dropped frame.
      return packet ? { kind: 'packet', packet } : { kind: 'other' }
    }
    case 'myInfo':
      return { kind: 'myNode', myNodeNum: variant.value.myNodeNum }
    case 'configCompleteId':
      return { kind: 'configComplete' }
    default:
      return { kind: 'other' }
  }
}

/**
 * Read the text out of a packet, if it is a text message.
 *
 * A packet that is not decoded, or is not TEXT_MESSAGE_APP, comes back as null:
 * the bridge only ever answers text, and only text it can see in clear.
 */
export function summarizePacket(packet: Mesh.MeshPacket): MeshPacketSummary | null {
  if (packet.payloadVariant.case !== 'decoded') return null
  const data = packet.payloadVariant.value
  if (data.portnum !== Portnums.PortNum.TEXT_MESSAGE_APP) return null
  return {
    from: packet.from,
    channel: packet.channel,
    portnum: data.portnum,
    text: new TextDecoder().decode(data.payload),
  }
}

/** A node number as it is written on a radio: `!a1b2c3d4`. */
export function formatNode(num: number): string {
  return `!${(num >>> 0).toString(16).padStart(8, '0')}`
}

/** Encode a frame to send to the radio, header included. */
export function encodeToRadio(payload: ToRadioPayload): Uint8Array {
  const body = toBinary(Mesh.ToRadioSchema, create(Mesh.ToRadioSchema, payload))
  const out = new Uint8Array(HEADER_BYTES + body.length)
  out[0] = FRAME_START1
  out[1] = FRAME_START2
  out[2] = (body.length >> 8) & 0xff
  out[3] = body.length & 0xff
  out.set(body, HEADER_BYTES)
  return out
}

/** What may be sent to a radio. */
export type ToRadioPayload =
  | { payloadVariant: { case: 'wantConfigId'; value: number } }
  | { payloadVariant: { case: 'packet'; value: Mesh.MeshPacket } }

/**
 * A text message addressed to this node, ready to hand the radio.
 *
 * Sent unencrypted on channel 0 (`channel: 0`) with `wantAck: false`: the
 * bridge is answering on the same channel the question arrived on is not an
 * option, because FromRadio does not say which key a packet used -- only the
 * channel index, and the radio decrypts before the bridge ever sees it. The
 * reply therefore goes out on the primary channel, which is what a node
 * configured for this bridge will be listening on.
 */
export function textPacket(text: string, to: number, id: number): Mesh.MeshPacket {
  return create(Mesh.MeshPacketSchema, {
    from: 0,
    to,
    channel: 0,
    id,
    wantAck: false,
    hopLimit: 3,
    priority: 0,
    payloadVariant: {
      case: 'decoded',
      value: create(Mesh.DataSchema, {
        portnum: Portnums.PortNum.TEXT_MESSAGE_APP,
        payload: new TextEncoder().encode(text),
      }),
    },
  })
}
