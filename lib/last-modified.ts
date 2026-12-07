/** Later of published/updated, ignoring same-day touches (autosaves right after publishing). */
export function lastModified(published: string | null | undefined, updated: string | null | undefined): string | null {
  if (!published) return updated ?? null
  if (!updated) return published
  return new Date(updated).getTime() - new Date(published).getTime() > 86_400_000 ? updated : published
}
