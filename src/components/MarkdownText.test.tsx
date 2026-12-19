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

  it('opens links in a new tab, autolinked addresses included', () => {
    render(<MarkdownText text={'Read [the docs](https://docs.example/) or https://other.example/page.'} />)
    for (const name of ['the docs', 'https://other.example/page']) {
      const link = screen.getByRole('link', { name })
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow')
    }
  })

  it('makes an address in backticks a link, but not other code', () => {
    const { container } = render(<MarkdownText text={'Go to `https://x.example/a` and run `npm test`.\n\n```\nhttps://x.example/b\n```'} />)
    expect(screen.getByRole('link', { name: 'https://x.example/a' })).toHaveAttribute('href', 'https://x.example/a')
    expect(screen.queryByRole('link', { name: 'npm test' })).toBeNull()
    expect(container.querySelector('pre a')).toBeNull()
  })

  it('refuses a javascript: link', () => {
    render(<MarkdownText text={'[click](javascript:alert(1))'} />)
    expect(screen.queryByRole('link', { name: 'click' })).toBeNull()
  })
})
