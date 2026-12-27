/** A follow-up asked in a lookup, with its answer. */
export interface Followup {
  q: string
  a: string
}

/** Follow-ups one lookup takes; the server refuses more. */
export const MAX_FOLLOWUPS = 3

/** The question "Ask in chat" sends: the last follow-up, else what the phrase means. */
export function chatQuestion(phrase: string, followups: Followup[]): string {
  const last = followups.at(-1)?.q
  if (last) return `About "${phrase}" in your reply above: ${last}`
  return `What does "${phrase}" mean in your reply above?`
}
