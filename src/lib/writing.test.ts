import { describe, it, expect } from 'vitest'
import { savedMessage } from './writing.ts'

describe('savedMessage', () => {
  it('names new pages, and pages saved before', () => {
    const page = (id: number, added: boolean, requeued = false) => ({ id, added, requeued, status: 'queued' as const })
    expect(savedMessage([page(12, true)])).toBe('Saved as page 12; transcribing in the background')
    expect(savedMessage([page(12, true), page(13, true), page(14, true)])).toBe('Saved as pages 12, 13 and 14; transcribing in the background')
    expect(savedMessage([page(12, false)])).toBe('Already saved as page 12')
    expect(savedMessage([page(12, true), page(9, false)])).toBe('Saved as page 12; transcribing in the background; already saved as page 9')
    expect(savedMessage([page(9, false, true)])).toBe('Saved as page 9; transcribing in the background')
  })
})
