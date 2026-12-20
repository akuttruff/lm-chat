import { describe, it, expect } from 'vitest'
import { Mesh, Portnums } from '@meshtastic/protobufs'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import {
  FRAME_START1, FRAME_START2, HEADER_BYTES, MAX_FRAME_BYTES,
  encodeToRadio, formatNode, parseFrames, summarizePacket, textPacket,
} from './mesh-radio.ts'

/**
 * The header written out as the client-api docs state it, not read back from the
 * module under test: the framing constants are pinned here so a wrong value in
 * the code fails these tests instead of the tests agreeing with the bug.
 */
const WIRE_START1 = 0x94
const WIRE_START2 = 0xc3

describe('framing constants', () => {
  it('matches the header the Meshtastic client API specifies', () => {
    expect(FRAME_START1).toBe(WIRE_START1)
    expect(FRAME_START2).toBe(WIRE_START2)
    expect(HEADER_BYTES).toBe(4)
    expect(MAX_FRAME_BYTES).toBe(512)
  })
})

/**
 * A frame exactly as a radio would put it on the wire: the four-byte header and
 * an encoded FromRadio behind it. Building these here rather than stubbing the
 * parser means the framing tests exercise the bytes, not a mock of the bytes.
 */
function radioFrame(variant: string, value: unknown): Uint8Array {
  const body = toBinary(Mesh.FromRadioSchema, create(Mesh.FromRadioSchema, {
    payloadVariant: { case: variant as never, value: value as never },
  } as never))
  const out = new Uint8Array(4 + body.length)
  out[0] = WIRE_START1
  out[1] = WIRE_START2
  out[2] = (body.length >> 8) & 0xff
  out[3] = body.length & 0xff
  out.set(body, 4)
  return out
}

/** A text packet as the radio delivers it: decrypted, TEXT_MESSAGE_APP. */
function textFrame(from: number, text: string, channel = 0): Uint8Array {
  const packet = create(Mesh.MeshPacketSchema, {
    from,
    to: 0x1234,
    channel,
    id: 7,
    payloadVariant: {
      case: 'decoded',
      value: create(Mesh.DataSchema, { portnum: Portnums.PortNum.TEXT_MESSAGE_APP, payload: new TextEncoder().encode(text) }),
    },
  })
  return radioFrame('packet', packet)
}

describe('parseFrames', () => {
  it('reads a text packet off the wire with its sender and text intact', () => {
    const { outcomes, consumed } = parseFrames(textFrame(0xdeadbeef, "What's 12x12?"))
    expect(outcomes).toHaveLength(1)
    const first = outcomes[0]!
    expect(first.kind).toBe('frame')
    if (first.kind !== 'frame') return
    expect(first.from.kind).toBe('packet')
    if (first.from.kind !== 'packet') return
    expect(formatNode(first.from.packet.from)).toBe('!deadbeef')
    expect(first.from.packet.text).toBe("What's 12x12?")
    expect(first.from.packet.channel).toBe(0)
    expect(consumed).toBeGreaterThanOrEqual(HEADER_BYTES)
  })

  it('reads several frames from one read', () => {
    const both = new Uint8Array([...textFrame(0xaaaa, 'one'), ...textFrame(0xbbbb, 'two')])
    const { outcomes, consumed } = parseFrames(both)
    expect(outcomes.map((o) => o.kind)).toEqual(['frame', 'frame'])
    expect(consumed).toBe(both.length)
  })

  it('asks for more bytes when a frame is split across two reads', () => {
    const wire = textFrame(0xdeadbeef, 'a reply that is long enough to matter')
    const half = wire.subarray(0, 9)
    const first = parseFrames(half)
    expect(first.outcomes).toHaveLength(0)
    expect(first.consumed).toBe(0)

    // The rest arrives on the next read and the frame is complete then.
    const rest = parseFrames(wire)
    expect(rest.outcomes).toHaveLength(1)
    expect(rest.outcomes[0]!.kind).toBe('frame')
  })

  it('skips the debug console text a radio prints between frames', () => {
    const noise = new TextEncoder().encode('INFO  | starting up\n')
    const wire = new Uint8Array([...noise, ...textFrame(0xcccc, 'hello')])
    const { outcomes, consumed } = parseFrames(wire)
    expect(outcomes).toHaveLength(1)
    if (outcomes[0]!.kind !== 'frame') return
    if (outcomes[0]!.from.kind !== 'packet') return
    expect(outcomes[0]!.from.packet.text).toBe('hello')
    expect(consumed).toBe(wire.length)
  })

  it('discards a frame that declares a corrupt length instead of trusting it', () => {
    // A header claiming more than the firmware's own limit: the radio would
    // treat it as garbage, so the bridge resynchronises rather than waiting
    // forever for bytes that will never come.
    const bogus = new Uint8Array([WIRE_START1, WIRE_START2, 0xff, 0xff])
    const wire = new Uint8Array([...bogus, ...textFrame(0xdddd, 'after')])
    const { outcomes } = parseFrames(wire)
    const texts = outcomes
      .filter((o): o is Extract<typeof o, { kind: 'frame' }> => o.kind === 'frame')
      .map((o) => (o.from.kind === 'packet' ? o.from.packet.text : null))
    expect(texts).toContain('after')
  })

  it('gives up scanning after a bounded stretch of non-frame bytes', () => {
    const junk = new Uint8Array(MAX_FRAME_BYTES * 3).fill(0x41)
    const { consumed } = parseFrames(junk)
    expect(consumed).toBeLessThanOrEqual(junk.length)
    expect(consumed).toBeLessThan(junk.length)
  })

  it('reports a body that is not a valid FromRadio as a skip, not a crash', () => {
    const body = new Uint8Array([0xff, 0x01, 0x02, 0x03])
    const wire = new Uint8Array([
      FRAME_START1, FRAME_START2, (body.length >> 8) & 0xff, body.length & 0xff, ...body,
    ])
    const { outcomes } = parseFrames(wire)
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]!.kind).toBe('skip')
  })

  it('reads myInfo to learn this node\'s own number', () => {
    const wire = radioFrame('myInfo', create(Mesh.MyNodeInfoSchema, { myNodeNum: 0x12345678 }))
    const { outcomes } = parseFrames(wire)
    expect(outcomes[0]!.kind).toBe('frame')
    if (outcomes[0]!.kind !== 'frame') return
    expect(outcomes[0]!.from).toEqual({ kind: 'myNode', myNodeNum: 0x12345678 })
  })

  it('reads configCompleteId, which is the radio saying the download is done', () => {
    const wire = radioFrame('configCompleteId', 3)
    const { outcomes } = parseFrames(wire)
    if (outcomes[0]!.kind !== 'frame') return
    expect(outcomes[0]!.from.kind).toBe('configComplete')
  })
})

describe('summarizePacket', () => {
  it('ignores a packet that is not text', () => {
    const packet = create(Mesh.MeshPacketSchema, {
      from: 1, to: 2, channel: 0,
      payloadVariant: { case: 'decoded', value: create(Mesh.DataSchema, { portnum: Portnums.PortNum.POSITION_APP, payload: new Uint8Array([1, 2]) }) },
    })
    expect(summarizePacket(packet)).toBeNull()
  })

  it('ignores an encrypted packet, which this bridge has no key for', () => {
    const packet = create(Mesh.MeshPacketSchema, {
      from: 1, to: 2, channel: 1,
      payloadVariant: { case: 'encrypted', value: new Uint8Array([9, 9, 9]) },
    })
    expect(summarizePacket(packet)).toBeNull()
  })
})

describe('encodeToRadio', () => {
  it('frames what it sends the same way the radio frames what it sends back', () => {
    const wire = encodeToRadio({ payloadVariant: { case: 'packet', value: textPacket('hi', 0x99, 1) } })
    // Compared against the documented header, not against the module's own
    // constants, so the encoder cannot pass by sharing a wrong value.
    expect(wire[0]).toBe(WIRE_START1)
    expect(wire[1]).toBe(WIRE_START2)
    const length = (wire[2] << 8) | wire[3]
    expect(length).toBe(wire.length - 4)
  })

  it('sends a startConfig request the radio can actually see', () => {
    // wantConfigId has to be nonzero: protobuf leaves a zero-valued field off
    // the wire, so 0 would send an empty message the radio ignores.
    const wire = encodeToRadio({ payloadVariant: { case: 'wantConfigId', value: 1 } })
    const body = wire.subarray(HEADER_BYTES)
    expect(body.length).toBeGreaterThan(0)
    const decoded = fromBinary(Mesh.ToRadioSchema, body)
    expect(decoded.payloadVariant.case).toBe('wantConfigId')
  })
})

describe('textPacket', () => {
  it('carries the text a radio will put on air', () => {
    const packet = textPacket('144 (1/1)', 0xabcd, 5)
    expect(packet.to).toBe(0xabcd)
    if (packet.payloadVariant.case !== 'decoded') throw new Error('expected decoded')
    expect(new TextDecoder().decode(packet.payloadVariant.value.payload)).toBe('144 (1/1)')
    expect(packet.payloadVariant.value.portnum).toBe(Portnums.PortNum.TEXT_MESSAGE_APP)
  })
})

describe('formatNode', () => {
  it('writes a node number the way a radio shows it', () => {
    expect(formatNode(0xdeadbeef)).toBe('!deadbeef')
    expect(formatNode(0x1)).toBe('!00000001')
  })
})