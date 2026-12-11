import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import MarkdownText from './MarkdownText.tsx'

describe('MarkdownText', () => {
  it('shows an image in a reply as a link, never loading it', () => {
    const { container } = render(<MarkdownText text={'Here: ![chart](https://attacker.example/c.png?d=secret) done'} />)
    expect(container.querySelector('img')).toBeNull()
    const link = screen.getByRole('link', { name: '[image: chart]' })
    expect(link).toHaveAttribute('href', 'https://attacker.example/c.png?d=secret')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow')
    expect(link).toHaveAttribute('title', 'https://attacker.example/c.png?d=secret')
  })

  it('labels an image with no alt text, and still renders ordinary links', () => {
    render(<MarkdownText text={'![](https://x.example/a.png) and [docs](https://docs.example/)'} />)
    expect(screen.getByRole('link', { name: '[image: image]' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute('href', 'https://docs.example/')
  })
})
