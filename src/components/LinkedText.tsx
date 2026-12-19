import { linkPieces } from '../lib/links'

/** Plain text with its web addresses as links, opened in a new tab so the chat stays put. */
export default function LinkedText({ text }: { text: string }) {
  return (
    <>
      {linkPieces(text).map((p, i) => p.href
        ? <a key={i} href={p.href} target="_blank" rel="noopener noreferrer nofollow">{p.text}</a>
        : p.text)}
    </>
  )
}
