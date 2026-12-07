/**
 * `pdf-to-markdown` — port of opencode-froggy's tool.
 *
 * The original uses pdfjs-dist to read positioned text items and infer
 * headings/lists/paragraphs. This port uses `pdf-parse` instead: it is the PDF
 * reader already shipped by the Hivekeep host (so a Git-installed plugin works
 * with no dependency install step), and it returns plain page text. The
 * Markdown heuristics below work on that text: de-hyphenation, paragraph
 * merging, heading and list detection, page-number removal.
 */

import { tool, z, type ToolRegistration } from '@hivekeep/sdk'
import { readFile } from 'fs/promises'

type PdfParse = (data: Uint8Array) => Promise<{ text: string; numpages?: number }>

function isBullet(line: string): boolean {
  return /^(?:[-•*]|\d+[.)])\s+/.test(line.trim())
}

function isPageNumber(line: string): boolean {
  return /^\s*(?:page\s*)?\d{1,4}\s*$/i.test(line)
}

function looksLikeHeading(line: string, next: string | undefined): boolean {
  const text = line.trim()
  if (text.length === 0 || text.length > 80) return false
  if (isBullet(text)) return false
  if (/[.,;:!?]$/.test(text)) return false
  const words = text.split(/\s+/)
  if (words.length > 10) return false
  const isUpper = text === text.toUpperCase() && /[A-Z]/.test(text)
  const isTitle = words.every((word) => /^[A-Z0-9(#]/.test(word) || /^(of|and|the|for|to|in|on|a|an)$/i.test(word))
  // A heading is typically followed by content, not by another fragment of the
  // same sentence.
  const nextContinues = next != null && /^[a-z(,;:]/.test(next.trim())
  return (isUpper || isTitle) && !nextContinues
}

/**
 * Convert the plain text of a PDF into Markdown.
 *
 * Deliberately conservative: it never invents structure it cannot see. It
 * removes form feeds and page numbers, joins hyphenated line breaks, turns
 * short standalone lines into `##` headings, keeps bullets/numbered lists and
 * merges everything else into paragraphs separated by blank lines.
 */
export function textToMarkdown(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/\f/g, '\n\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/g, ''))

  const blocks: string[] = []
  let paragraph: string[] = []

  const flush = () => {
    if (paragraph.length === 0) return
    blocks.push(paragraph.join(' ').replace(/\s+/g, ' ').trim())
    paragraph = []
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const line = raw.trim()
    const next = lines[i + 1]

    if (line === '' || isPageNumber(line)) {
      flush()
      continue
    }

    const previous = paragraph[paragraph.length - 1]
    if (previous !== undefined && /-$/.test(previous) && /^[a-z]/.test(line)) {
      // De-hyphenate wrapped words: "coordina-" + "tion" → "coordination".
      paragraph[paragraph.length - 1] = previous.slice(0, -1) + line
      continue
    }

    if (isBullet(line)) {
      flush()
      blocks.push(line.replace(/^[•*]\s+/, '- '))
      continue
    }

    if (looksLikeHeading(line, next)) {
      flush()
      blocks.push(`## ${line}`)
      continue
    }

    paragraph.push(line)
  }
  flush()

  return blocks.join('\n\n')
}

export function createPdfToMarkdownTool(): ToolRegistration {
  return {
    availability: ['main', 'sub-agent'],
    readOnly: true,
    label: 'PDF to Markdown',
    create: () =>
      tool({
        description:
          'Convert a text-based PDF file into Markdown (headings, paragraphs, lists). Image-only PDFs may return empty output.',
        inputSchema: z.object({
          filePath: z.string().describe('Absolute path to the PDF file'),
          maxPages: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe('Only convert the first N pages of extracted text'),
        }),
        execute: async ({ filePath, maxPages }) => {
          const data = new Uint8Array(await readFile(filePath))
          const pdfParse = ((await import('pdf-parse')) as unknown as { default: PdfParse }).default
          const parsed = await pdfParse(data)
          let text = parsed.text
          if (maxPages != null && parsed.numpages != null && maxPages < parsed.numpages) {
            // pdf-parse exposes no per-page callback here; approximate by
            // keeping the leading share of the text.
            text = text.slice(0, Math.ceil((text.length * maxPages) / parsed.numpages))
          }
          return textToMarkdown(text) || '_(no extractable text)_'
        },
      }),
  }
}
