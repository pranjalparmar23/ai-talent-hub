// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useDocumentTitle } from './useDocumentTitle'

const APP = 'The app title'

beforeEach(() => {
  document.title = APP
})

afterEach(() => {
  cleanup()
  document.title = ''
})

describe('useDocumentTitle', () => {
  it('names the screen', () => {
    renderHook(() => useDocumentTitle('Interview: Backend Engineer at Amazon'))

    expect(document.title).toBe('Interview: Backend Engineer at Amazon')
  })

  it('puts the old title back when the screen goes away', () => {
    const { unmount } = renderHook(() => useDocumentTitle('Interview'))

    unmount()

    expect(document.title).toBe(APP)
  })

  it('follows a title that changes, and goes back to the app title, not to the one before', () => {
    const { rerender, unmount } = renderHook(({ title }) => useDocumentTitle(title), {
      initialProps: { title: 'Loading interview…' as string | null },
    })
    expect(document.title).toBe('Loading interview…')

    rerender({ title: 'Interview: Backend Engineer at Amazon' })
    expect(document.title).toBe('Interview: Backend Engineer at Amazon')

    unmount()
    expect(document.title).toBe(APP)
  })

  it.each([null, '', '   '])('leaves the title alone for %j', (title) => {
    renderHook(() => useDocumentTitle(title))

    expect(document.title).toBe(APP)
  })

  it('puts the old title back when the title becomes empty', () => {
    const { rerender } = renderHook(({ title }) => useDocumentTitle(title), {
      initialProps: { title: 'Interview' as string | null },
    })

    rerender({ title: null })

    expect(document.title).toBe(APP)
  })

  it('works under strict mode, which runs the effect twice', () => {
    const { unmount } = renderHook(() => useDocumentTitle('Interview'), { wrapper: StrictMode })
    expect(document.title).toBe('Interview')

    unmount()

    expect(document.title).toBe(APP)
  })
})