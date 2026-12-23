/** Process-wide handle to the learn controller's `reviewText` (2.4.16), so modules outside advisor.ts can hand text to the librarian. */
export type Reviewer = (input: { rootID: string; label: string; text: string }) => Promise<boolean>

const KEY = Symbol.for("apex.learn.reviewer.v1")

export function setLearnReviewer(fn: Reviewer | undefined): void {
  ;(globalThis as Record<symbol, Reviewer | undefined>)[KEY] = fn
}

export function getLearnReviewer(): Reviewer | undefined {
  return (globalThis as Record<symbol, Reviewer | undefined>)[KEY]
}
