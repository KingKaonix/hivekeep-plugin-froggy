/**
 * LLM-facing tools for the project memory, ported from opencode-froggy's
 * `task-board`, `knowledge`, `memory-overview`, `memory-review` and
 * `memory-backup` tools.
 */

import { tool, z, type ToolRegistration } from '@hivekeep/sdk'
import { readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { isAbsolute, join } from 'path'
import {
  ProjectMemory,
  TASK_STATUSES,
  MemoryError,
  type TaskStatus,
} from './store'

const availability = ['main', 'sub-agent'] as const

const taskBoardInput = z.object({
  action: z
    .enum(['list', 'get', 'save', 'remove', 'history', 'restore'])
    .describe('Operation to perform on the task board'),
  id: z.string().optional().describe('Task id (required for get/save-update/remove/history/restore)'),
  title: z.string().optional().describe('Task title (required when creating)'),
  description: z.string().optional().describe('Current task synthesis in Markdown'),
  status: z.enum(TASK_STATUSES).optional().describe('Task status'),
  status_filter: z.enum(TASK_STATUSES).optional().describe('Filter for action=list'),
  expected_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Current version of the task (required to update or remove)'),
  restore_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Removal version to restore (from action=history)'),
})

const knowledgeInput = z.object({
  action: z
    .enum(['topics', 'list', 'search', 'get', 'save', 'remove', 'history', 'restore'])
    .describe('Operation to perform on project knowledge'),
  id: z.string().optional().describe('Knowledge id (required for get/save-update/remove/history/restore)'),
  topic: z.string().optional().describe('Topic (required when creating; filters list/search)'),
  title: z.string().optional().describe('Entry title (required when creating)'),
  content: z.string().optional().describe('Durable knowledge in Markdown (required when creating)'),
  query: z.string().optional().describe('Search query (required for action=search)'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(16000)
    .optional()
    .describe('Max hits for action=search (≤50) or max characters for action=get'),
  offset: z.number().int().min(0).optional().describe('Character offset for action=get'),
  version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Expected version for action=get (required for continuation reads)'),
  expected_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Current version of the entry (required to update or remove)'),
  restore_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Removal version to restore (from action=history)'),
})

function requireId(id: string | undefined, action: string): string {
  if (!id) throw new MemoryError('INVALID_INPUT', `id is required for action=${action}`)
  return id
}

function requireVersion(version: number | undefined, field: string): number {
  if (version == null) throw new MemoryError('INVALID_INPUT', `${field} is required`)
  return version
}

function formatTask(task: {
  id: string
  title: string
  status: TaskStatus
  description: string
  version: number
  updatedAt: number
}): string {
  return [
    `### ${task.title}`,
    `- id: \`${task.id}\``,
    `- status: ${task.status}`,
    `- version: ${task.version}`,
    `- updated: ${new Date(task.updatedAt).toISOString()}`,
    '',
    task.description || '_(no description)_',
  ].join('\n')
}

export interface MemoryToolOptions {
  /**
   * Optional write gate, mirroring froggy's "only memory-manager writes"
   * rule. Receives the calling Agent's id; return false to deny mutations.
   * Reads are always allowed.
   */
  canWrite?: (agentId: string) => boolean
}

function ensureWriter(options: MemoryToolOptions | undefined, agentId: string): void {
  if (options?.canWrite && !options.canWrite(agentId)) {
    throw new MemoryError(
      'WRITE_DENIED',
      'Only the configured memory writer agents may change project memory',
    )
  }
}

export function createMemoryTools(
  memory: ProjectMemory,
  options?: MemoryToolOptions,
): Record<string, ToolRegistration> {
  return {
    memory_overview: {
      availability: [...availability],
      readOnly: true,
      concurrencySafe: true,
      label: 'Project memory overview',
      create: () =>
        tool({
          description:
            'Show the project memory at a glance: task counts by status and knowledge entries per topic.',
          inputSchema: z.object({}),
          execute: async () => {
            const overview = await memory.overview()
            const taskLines = TASK_STATUSES.map((status) => `- ${status}: ${overview.tasks[status]}`)
            const topicLines =
              overview.knowledgeTopics.length > 0
                ? overview.knowledgeTopics.map((t) => `- ${t.topic}: ${t.entries}`)
                : ['- _(empty)_']
            return [
              '# Project memory',
              '',
              `## Tasks (${overview.taskTotal})`,
              ...taskLines,
              '',
              `## Knowledge (${overview.knowledgeTotal})`,
              ...topicLines,
            ].join('\n')
          },
        }),
    },

    task_board: {
      availability: [...availability],
      label: 'Task board',
      create: (execCtx) =>
        tool({
          description:
            'Durable project task board. Actions: list, get, save (create or update), remove, history, restore. Updates and removals require the current expected_version; only the current and one previous version are retained.',
          inputSchema: taskBoardInput,
          execute: async (input) => {
            switch (input.action) {
              case 'list': {
                const tasks = await memory.listTasks(input.status_filter)
                if (tasks.length === 0) return 'No tasks.'
                const byStatus = TASK_STATUSES.map((status) => {
                  const group = tasks.filter((task) => task.status === status)
                  if (group.length === 0) return ''
                  return [
                    `## ${status} (${group.length})`,
                    ...group.map((task) => `- \`${task.id}\` (v${task.version}) ${task.title}`),
                  ].join('\n')
                }).filter(Boolean)
                return byStatus.join('\n\n')
              }
              case 'get': {
                const task = await memory.getTask(requireId(input.id, 'get'))
                return formatTask(task)
              }
              case 'save': {
                ensureWriter(options, execCtx.agentId)
                const task = await memory.saveTask({
                  id: input.id,
                  title: input.title,
                  description: input.description,
                  status: input.status,
                  expectedVersion: input.expected_version,
                })
                return `Saved task \`${task.id}\` at version ${task.version}.\n\n${formatTask(task)}`
              }
              case 'remove': {
                ensureWriter(options, execCtx.agentId)
                const result = await memory.removeTask(
                  requireId(input.id, 'remove'),
                  requireVersion(input.expected_version, 'expected_version'),
                )
                return `Removed task \`${result.id}\`. Restore with action=restore and restore_version=${result.removalVersion}.`
              }
              case 'history': {
                const history = await memory.taskHistory(requireId(input.id, 'history'))
                const lines = history.versions.map(
                  (version) => `- v${version.version} (${new Date(version.updatedAt).toISOString()}): ${version.data.title} [${version.data.status}]`,
                )
                const removed = history.removed
                  ? `\nRemoved at version ${history.removed.version} (${new Date(history.removed.at).toISOString()}).`
                  : ''
                return [`# History for \`${history.id}\``, ...lines].join('\n') + removed
              }
              case 'restore': {
                ensureWriter(options, execCtx.agentId)
                const task = await memory.restoreTask(
                  requireId(input.id, 'restore'),
                  requireVersion(input.restore_version, 'restore_version'),
                )
                return `Restored task \`${task.id}\` at version ${task.version}.\n\n${formatTask(task)}`
              }
            }
          },
        }),
    },

    knowledge: {
      availability: [...availability],
      label: 'Project knowledge',
      create: (execCtx) =>
        tool({
          description:
            'Durable, topic-organized project knowledge. Actions: topics, list, search, get, save, remove, history, restore. Search is ranked full-text with excerpts. Updates and removals require the current expected_version.',
          inputSchema: knowledgeInput,
          execute: async (input) => {
            switch (input.action) {
              case 'topics': {
                const topics = await memory.knowledgeTopics()
                if (topics.length === 0) return 'No knowledge topics yet.'
                return ['# Knowledge topics', ...topics.map((t) => `- ${t.topic}: ${t.entries}`)].join('\n')
              }
              case 'list': {
                const entries = await memory.knowledgeList(input.topic)
                if (entries.length === 0) return 'No knowledge entries.'
                return entries
                  .map((entry) => `- \`${entry.id}\` (v${entry.version}) [${entry.topic}] ${entry.title}`)
                  .join('\n')
              }
              case 'search': {
                if (!input.query) throw new MemoryError('INVALID_INPUT', 'query is required for action=search')
                const hits = await memory.searchKnowledge(input.query, {
                  topic: input.topic,
                  // `limit` is shared with action=get (characters), but a
                  // search result list is capped much lower.
                  limit: input.limit == null ? undefined : Math.min(input.limit, 50),
                })
                if (hits.length === 0) return `No matches for "${input.query}".`
                return [
                  `# Matches for "${input.query}"`,
                  ...hits.map(
                    (hit, index) =>
                      `${index + 1}. \`${hit.id}\` [${hit.topic}] ${hit.title} (score ${hit.score})\n   ${hit.excerpt}`,
                  ),
                ].join('\n')
              }
              case 'get': {
                const entry = await memory.getKnowledge(
                  requireId(input.id, 'get'),
                  input.offset ?? 0,
                  input.limit ?? 8000,
                  input.version,
                )
                return [
                  `# ${entry.title}`,
                  `- id: \`${entry.id}\``,
                  `- topic: ${entry.topic}`,
                  `- version: ${entry.version}`,
                  `- chars: ${entry.offset}-${entry.offset + entry.content.length} of ${entry.total}`,
                  entry.nextOffset != null ? `- next_offset: ${entry.nextOffset}` : '',
                  '',
                  entry.content,
                ]
                  .filter(Boolean)
                  .join('\n')
              }
              case 'save': {
                ensureWriter(options, execCtx.agentId)
                const entry = await memory.saveKnowledge({
                  id: input.id,
                  topic: input.topic,
                  title: input.title,
                  content: input.content,
                  expectedVersion: input.expected_version,
                })
                return `Saved knowledge \`${entry.id}\` at version ${entry.version} in topic "${entry.topic}".`
              }
              case 'remove': {
                ensureWriter(options, execCtx.agentId)
                const result = await memory.removeKnowledge(
                  requireId(input.id, 'remove'),
                  requireVersion(input.expected_version, 'expected_version'),
                )
                return `Removed knowledge \`${result.id}\`. Restore with action=restore and restore_version=${result.removalVersion}.`
              }
              case 'history': {
                const history = await memory.knowledgeHistory(requireId(input.id, 'history'))
                const lines = history.versions.map(
                  (version) => `- v${version.version} (${new Date(version.updatedAt).toISOString()}): ${version.data.title} [${version.data.topic}]`,
                )
                const removed = history.removed
                  ? `\nRemoved at version ${history.removed.version} (${new Date(history.removed.at).toISOString()}).`
                  : ''
                return [`# History for \`${history.id}\``, ...lines].join('\n') + removed
              }
              case 'restore': {
                ensureWriter(options, execCtx.agentId)
                const entry = await memory.restoreKnowledge(
                  requireId(input.id, 'restore'),
                  requireVersion(input.restore_version, 'restore_version'),
                )
                return `Restored knowledge \`${entry.id}\` at version ${entry.version}.`
              }
            }
          },
        }),
    },

    memory_review: {
      availability: [...availability],
      readOnly: true,
      concurrencySafe: true,
      label: 'Project memory review',
      create: () =>
        tool({
          description:
            'Inventory tasks and knowledge for an on-demand memory review, paginated. Proposes nothing: read the entries you need with task_board/knowledge before suggesting changes.',
          inputSchema: z.object({
            page: z.number().int().min(0).optional().describe('Page number (default 0)'),
          }),
          execute: async ({ page }) => {
            const inventory = await memory.reviewInventory(page ?? 0)
            const lines = inventory.entries.map(
              (entry) =>
                `- [${entry.kind}] \`${entry.id}\` (v${entry.version}${entry.removed ? ', removed' : ''}) ${entry.title}${entry.topic ? ` [${entry.topic}]` : ''}${entry.status ? ` {${entry.status}}` : ''}`,
            )
            return [
              `# Memory inventory (page ${inventory.page}, ${inventory.entries.length}/${inventory.total})`,
              ...lines,
              inventory.nextPage != null ? `\nNext page: ${inventory.nextPage}` : '',
            ].join('\n')
          },
        }),
    },

    memory_backup: {
      availability: [...availability],
      label: 'Back up project memory',
      create: (execCtx) =>
        tool({
          description:
            'Export every task and knowledge record (including retained previous versions and removals) to a new JSON file, verify it, and return its path and counts. Never overwrites an existing file.',
          inputSchema: z.object({
            path: z
              .string()
              .optional()
              .describe('Absolute file path to create. Defaults to a unique file in the system temp directory.'),
          }),
          execute: async ({ path }) => {
            ensureWriter(options, execCtx.agentId)
            if (path != null && !isAbsolute(path)) {
              throw new MemoryError('INVALID_INPUT', 'path must be absolute')
            }
            const backup = await memory.exportAll()
            const data = JSON.stringify(backup, null, 2)
            const target =
              path ??
              join(
                tmpdir(),
                `hivekeep-froggy-memory-${backup.exportedAt}-${Math.random().toString(36).slice(2, 8)}.json`,
              )
            try {
              // `wx` refuses to clobber an existing file; 0600 keeps the
              // backup private, like the original memory database backup.
              writeFileSync(target, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
            } catch (error) {
              if ((error as { code?: string }).code === 'EEXIST') {
                throw new MemoryError('ALREADY_EXISTS', `Refusing to overwrite existing file: ${target}`)
              }
              throw error
            }
            if (readFileSync(target, 'utf8') !== data) {
              throw new MemoryError('BACKUP_FAILED', `Backup verification failed: ${target}`)
            }
            return [
              '# Project memory backup',
              `- file: ${target}`,
              `- bytes: ${Buffer.byteLength(data)}`,
              `- tasks: ${backup.tasks.length}`,
              `- knowledge: ${backup.knowledge.length}`,
              `- exported_at: ${new Date(backup.exportedAt).toISOString()}`,
            ].join('\n')
          },
        }),
    },
  }
}
