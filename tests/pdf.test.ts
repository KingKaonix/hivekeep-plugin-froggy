import { describe, expect, it } from 'bun:test'
import { textToMarkdown } from '../src/tools/pdf-to-markdown'

describe('pdf to markdown heuristics', () => {
  it('returns an empty string for empty input', () => {
    expect(textToMarkdown('  \n\n  ')).toBe('')
  })

  it('joins wrapped and hyphenated lines into one paragraph', () => {
    const markdown = textToMarkdown('The plugin coordinates\nwork across agents and\ncoordina-\ntion loops.\n')
    expect(markdown).toBe('The plugin coordinates work across agents and coordination loops.')
  })

  it('infers headings, lists and paragraphs', () => {
    const markdown = textToMarkdown(
      [
        'DOCUMENT TITLE',
        '',
        'This is the first paragraph',
        'continuing on the next line.',
        '',
        'A second paragraph starts here.',
        '',
        '- first bullet',
        '1. numbered item',
        '',
        '42',
        '',
      ].join('\n'),
    )
    expect(markdown).toContain('## DOCUMENT TITLE')
    expect(markdown).toContain('This is the first paragraph continuing on the next line.')
    expect(markdown).toContain('A second paragraph starts here.')
    expect(markdown).toContain('- first bullet')
    expect(markdown).toContain('1. numbered item')
    // Bare page numbers are dropped.
    expect(markdown).not.toContain('42')
  })

  it('does not turn a sentence fragment into a heading', () => {
    const markdown = textToMarkdown('Chapter One\ncontinues right here.\n')
    expect(markdown).not.toContain('## Chapter One')
  })
})
