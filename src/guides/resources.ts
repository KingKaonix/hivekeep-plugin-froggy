/**
 * Bundled guidance assets ported from opencode-froggy (MIT).
 *
 * Hivekeep has no command or skill registry, so froggy's agent personas and
 * skills ship as readable resources instead: the `froggy_guide` tool returns
 * one of them, ready to paste into an Agent's system prompt or to load on
 * demand during a turn.
 *
 * Layout at the repository root:
 *   agents/<name>.md   agent personas
 *   skills/<name>.md   working practices
 */

import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const ROOT_DIR = join(import.meta.dir, '..', '..')

export type GuideKind = 'agent' | 'skill'

export interface GuideEntry {
  name: string
  kind: GuideKind
  path: string
}

function listMarkdown(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((file) => file.endsWith('.md'))
    .map((file) => file.slice(0, -3))
    .sort()
}

export function listGuides(): GuideEntry[] {
  const entries: GuideEntry[] = []
  for (const name of listMarkdown(join(ROOT_DIR, 'agents'))) {
    entries.push({ name, kind: 'agent', path: join(ROOT_DIR, 'agents', `${name}.md`) })
  }
  for (const name of listMarkdown(join(ROOT_DIR, 'skills'))) {
    entries.push({ name, kind: 'skill', path: join(ROOT_DIR, 'skills', `${name}.md`) })
  }
  return entries
}

export function readGuide(name: string): { name: string; kind: GuideKind; content: string } | null {
  const entry = listGuides().find((candidate) => candidate.name === name)
  if (!entry) return null
  return { name: entry.name, kind: entry.kind, content: readFileSync(entry.path, 'utf8') }
}

export function guideNames(): [string, ...string[]] {
  const names = listGuides().map((entry) => entry.name)
  return names.length > 0 ? (names as [string, ...string[]]) : ['none']
}
