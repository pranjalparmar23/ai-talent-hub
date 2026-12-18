// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { SourceItem } from '../services/api'
import { Notice, PageLink, SourceList } from './Sources'

afterEach(cleanup)

const page = (change: Partial<SourceItem> = {}): SourceItem => ({
  title: 'Get started with Docker',
  url: 'https://www.docs.docker.com/get-started/',
  licence: 'CC BY 4.0',
  attribution: '',
  ...change,
})

describe('PageLink', () => {
  it('opens a safe address in a new tab, without handing over the opener', () => {
    render(<PageLink url="https://example.com/a">The page</PageLink>)

    const link = screen.getByRole('link', { name: 'The page' })

    expect(link.getAttribute('href')).toBe('https://example.com/a')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it.each([
    ['javascript:alert(1)'],
    ['data:text/html,<p>x</p>'],
    ['/relative/path'],
    ['https://name:secret@example.com/'],
    ['   '],
    [''],
    [null],
    [undefined],
  ])('shows %s as plain text, not a link', (url) => {
    const { container } = render(<PageLink url={url}>The page</PageLink>)

    expect(screen.getByText('The page')).toBeTruthy()
    expect(screen.queryByRole('link')).toBeNull()
    // not even an anchor without an address
    expect(container.querySelector('a')).toBeNull()
    expect(container.querySelector('span')?.textContent).toBe('The page')
  })

  it('uses the look it was given instead of the usual one', () => {
    render(
      <PageLink url="https://example.com/a" className="my-own-look">
        The page
      </PageLink>,
    )

    const link = screen.getByRole('link')

    expect(link.className).toBe('my-own-look')
  })

  it('has the usual look, with an underline, when none is given', () => {
    render(<PageLink url="https://example.com/a">The page</PageLink>)

    expect(screen.getByRole('link').className).toContain('underline')
  })
})

describe('Notice', () => {
  it('shows the words from the backend as a note', () => {
    render(<Notice text="This question is not based on a reviewed source." />)

    expect(screen.getByRole('note').textContent).toBe('This question is not based on a reviewed source.')
  })

  it.each([[null], [undefined], [''], ['   \n ']])('shows nothing for %j', (text) => {
    const { container } = render(<Notice text={text} />)

    expect(container.firstChild).toBeNull()
  })

  it('adds the extra classes it was given', () => {
    render(<Notice text="A note." className="mt-9" />)

    expect(screen.getByRole('note').className).toContain('mt-9')
  })

  it('hides its icon from a screen reader', () => {
    render(<Notice text="A note." />)

    expect(screen.getByRole('note').querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')
  })
})

describe('SourceList', () => {
  it('names the list "Sources" and shows each page with its link, its host and its credit', () => {
    render(<SourceList sources={[page()]} />)

    const list = screen.getByRole('region', { name: 'Sources' })

    expect(within(list).getByRole('link', { name: 'Get started with Docker' }).getAttribute('href')).toBe(
      'https://www.docs.docker.com/get-started/',
    )
    // the host has no "www."
    expect(within(list).getByText('docs.docker.com')).toBeTruthy()
    expect(within(list).getByText('Licence: CC BY 4.0')).toBeTruthy()
  })

  it('shows the heading it was given', () => {
    render(<SourceList sources={[page()]} heading="Based on" />)

    const list = screen.getByRole('region', { name: 'Based on' })

    expect(within(list).getByText('Based on', { selector: 'p' })).toBeTruthy()
  })

  it('prefers the credit line of the page to its licence', () => {
    render(<SourceList sources={[page({ attribution: 'By the Docker team, CC BY 4.0' })]} />)

    expect(screen.getByText('By the Docker team, CC BY 4.0')).toBeTruthy()
    expect(screen.queryByText('Licence: CC BY 4.0')).toBeNull()
  })

  it('shows no credit line when the page has neither a credit nor a licence', () => {
    render(<SourceList sources={[page({ licence: '', attribution: '' })]} />)

    expect(screen.queryByText(/Licence/)).toBeNull()
    expect(screen.getAllByRole('listitem')[0]!.querySelectorAll('p')).toHaveLength(0)
  })

  it('shows a page with an unsafe address as plain text, with no host', () => {
    render(<SourceList sources={[page({ url: 'javascript:alert(1)' })]} />)

    const item = screen.getByRole('listitem')

    expect(within(item).getByText('Get started with Docker')).toBeTruthy()
    expect(within(item).queryByRole('link')).toBeNull()
    expect(item.textContent).not.toContain('alert')
  })

  it('shows each page once, in the order given', () => {
    render(
      <SourceList
        sources={[
          page({ title: 'First', url: 'https://example.com/1' }),
          page({ title: 'Second', url: 'https://example.com/2' }),
          page({ title: 'First again', url: 'https://example.com/1' }),
        ]}
      />,
    )

    const names = screen.getAllByRole('link').map((link) => link.textContent)

    expect(names).toEqual(['First', 'Second'])
  })

  it('shows a page that has a title but no address, once', () => {
    render(
      <SourceList
        sources={[page({ url: '', title: 'A page with no address' }), page({ url: '', title: 'A page with no address' })]}
      />,
    )

    const items = screen.getAllByRole('listitem')

    expect(items).toHaveLength(1)
    expect(within(items[0]!).getByText('A page with no address')).toBeTruthy()
    expect(within(items[0]!).queryByRole('link')).toBeNull()
  })

  it.each([[null], [undefined], [[]]])('shows nothing for %j', (sources) => {
    const { container } = render(<SourceList sources={sources} />)

    expect(container.firstChild).toBeNull()
  })

  it('adds the extra classes it was given', () => {
    render(<SourceList sources={[page()]} className="mt-6" />)

    expect(screen.getByRole('region').className).toContain('mt-6')
  })
})