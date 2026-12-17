import { useEffect } from 'react'

/**
 * Give the browser tab, and the screen reader that reads it first, a name for this screen
 * (Phase 8, task 13). The title is put back when the screen goes away or the title changes,
 * so a screen that forgets to set one shows the title of the app, not of the last screen.
 *
 * `null` or an empty string leaves the title alone.
 */
export function useDocumentTitle(title: string | null): void {
  useEffect(() => {
    if (title === null || title.trim() === '') return
    const before = document.title
    document.title = title
    return () => {
      document.title = before
    }
  }, [title])
}