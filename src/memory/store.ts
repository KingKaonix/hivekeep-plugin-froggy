/**
 * Versioned project memory on top of Hivekeep's plugin KV storage.
 *
 * This is a port of opencode-froggy's SQLite-backed project memory
 * (task board + knowledge base) to the `ctx.storage` API a Hivekeep plugin
 * receives. Semantics preserved from the original:
 *
 *   - every record is versioned; a write must present the current version
 *   - only the current and the immediately previous version are retained
 *   - removal keeps the last saved content plus a removal token, and can be
 *     restored with `history` / `restore`
 *   - knowledge records support ranked full-text search with excerpts
 *   - a backup exports every record including its retained previous version
 *
 * The store is deliberately transport-agnostic: it only needs the small KV
 * surface below, which `@hivekeep/sdk`'s PluginStorageAPI satisfies.
 */

export interface KV {
  get<T = unknown>(key: string): Promise<T | null>
  set<T = unknown>(key: string, value: T): Promise<void>
  delete(key: string): Promise<void>
  list(prefix?: string): Promise<string[]>
}

export type TaskStatus = 'todo' | 'in-progress' | 'blocked' | 'review' | 'done'

export const TASK_STATUSES: readonly TaskStatus[] = [
  'todo',
  'in-progress',
  'review',
  'blocked',
  'done',
] as const

export interface TaskData {
  title: string
  status: TaskStatus
  description: string
}

export interface KnowledgeData {
  topic: string
  title: string
  content: string
}

export interface VersionMeta {
  version: number
  updatedAt: number
}

export interface VersionedRecord<T> {
  id: string
  current: VersionMeta & { data: T }
  previous?: VersionMeta & { data: T }
  removed?: { at: number; token: string; version: number }
}

export interface TaskView extends VersionMeta, TaskData {
  id: string
}

export interface KnowledgeView extends VersionMeta, KnowledgeData {
  id: string
}

export interface SearchHit {
  id: string
  topic: string
  title: string
  score: number
  excerpt: string
}

export class MemoryError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
  }
}

// Content bounds keep a single record from swallowing the whole KV entry.
export const BOUNDS = {
  title: 200,
  topic: 80,
  taskDescription: 20_000,
  knowledgeContent: 200_000,
} as const

const TASK_PREFIX = 'task:'
const KNOWLEDGE_PREFIX = 'knowledge:'

function now(): number {
  return Date.now()
}

function newId(prefix: string): string {
  return `${prefix}_${now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

function randomToken(): string {
  return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
}

function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new MemoryError('INVALID_INPUT', `${field} must not be empty`)
  return trimmed
}

function bounded(value: string, max: number, field: string): string {
  if (Array.from(value).length > max) {
    throw new MemoryError('INVALID_INPUT', `${field} must not exceed ${max} characters`)
  }
  return value
}

// ─── Ranked search ───────────────────────────────────────────────────────────

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'in',
  'into', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was',
  'with', 'we', 'you', 'i',
])

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_./:-]+/g)
    .map((t) => t.replace(/^[.:/-]+|[.:/-]+$/g, ''))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

function excerptAround(content: string, terms: string[], radius = 120): string {
  const lower = content.toLowerCase()
  let best = -1
  for (const term of terms) {
    const index = lower.indexOf(term)
    if (index !== -1 && (best === -1 || index < best)) best = index
  }
  if (best === -1) {
    const head = content.replace(/\s+/g, ' ').trim()
    return head.length > radius * 2 ? `${head.slice(0, radius * 2)}…` : head
  }
  const start = Math.max(0, best - radius)
  const end = Math.min(content.length, best + radius)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < content.length ? '…' : ''
  return `${prefix}${content.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`
}

// ─── Store ──────────────────────────────────────────────────────────────────

export class ProjectMemory {
  /**
   * Serializes writes per record. The KV API has no compare-and-swap, so
   * without this two concurrent writers could both pass the version check
   * and the last one would silently win. Hivekeep runs plugins in a single
   * process, so an in-memory queue per key is enough.
   */
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(private readonly kv: KV) {}

  private async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const run = previous.then(operation, operation)
    const guard = run.catch(() => undefined)
    this.locks.set(key, guard)
    try {
      return await run
    } finally {
      if (this.locks.get(key) === guard) this.locks.delete(key)
    }
  }

  // ── Tasks ────────────────────────────────────────────────────────────────

  private taskKey(id: string): string {
    return `${TASK_PREFIX}${id}`
  }

  private async readTask(id: string): Promise<VersionedRecord<TaskData> | null> {
    return this.kv.get<VersionedRecord<TaskData>>(this.taskKey(id))
  }

  private async writeTask(record: VersionedRecord<TaskData>): Promise<void> {
    await this.kv.set(this.taskKey(record.id), record)
  }

  async listTasks(status?: TaskStatus): Promise<TaskView[]> {
    const keys = await this.kv.list(TASK_PREFIX)
    const views: TaskView[] = []
    for (const key of keys) {
      const record = await this.kv.get<VersionedRecord<TaskData>>(key)
      if (!record || record.removed) continue
      if (status && record.current.data.status !== status) continue
      views.push({
        id: record.id,
        version: record.current.version,
        updatedAt: record.current.updatedAt,
        ...record.current.data,
      })
    }
    return views.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  }

  async getTask(id: string): Promise<TaskView> {
    const record = await this.readTask(id)
    if (!record) throw new MemoryError('NOT_FOUND', `Task "${id}" does not exist`)
    if (record.removed) {
      throw new MemoryError('REMOVED', `Task "${id}" was removed (restorable at version ${record.removed.version})`)
    }
    return {
      id: record.id,
      version: record.current.version,
      updatedAt: record.current.updatedAt,
      ...record.current.data,
    }
  }

  async saveTask(input: {
    id?: string
    title?: string
    description?: string
    status?: TaskStatus
    expectedVersion?: number
  }): Promise<TaskView> {
    if (!input.id) {
      if (input.expectedVersion != null) {
        throw new MemoryError('INVALID_INPUT', 'expectedVersion is only valid when updating an existing task')
      }
      return this.createTask(input)
    }
    return this.withLock(this.taskKey(input.id), () => this.updateTask(input.id!, input))
  }

  private async createTask(input: {
    title?: string
    description?: string
    status?: TaskStatus
  }): Promise<TaskView> {
    const title = bounded(requireNonEmpty(input.title ?? '', 'title'), BOUNDS.title, 'title')
    const description = bounded(input.description ?? '', BOUNDS.taskDescription, 'description')
    const status = input.status ?? 'todo'
    if (!TASK_STATUSES.includes(status)) {
      throw new MemoryError('INVALID_INPUT', `Unknown task status "${status}"`)
    }
    const record: VersionedRecord<TaskData> = {
      id: newId('task'),
      current: { version: 1, updatedAt: now(), data: { title, description, status } },
    }
    await this.writeTask(record)
    return { id: record.id, version: 1, updatedAt: record.current.updatedAt, ...record.current.data }
  }

  private async updateTask(
    id: string,
    input: { title?: string; description?: string; status?: TaskStatus; expectedVersion?: number },
  ): Promise<TaskView> {
    const existing = await this.readTask(id)
    if (!existing) throw new MemoryError('NOT_FOUND', `Task "${id}" does not exist`)
    if (existing.removed) {
      throw new MemoryError('REMOVED', `Task "${id}" was removed; restore it first`)
    }
    if (input.expectedVersion == null) {
      throw new MemoryError(
        'VERSION_REQUIRED',
        `Updating task "${id}" requires expectedVersion (current is ${existing.current.version})`,
      )
    }
    if (input.expectedVersion !== existing.current.version) {
      throw new MemoryError(
        'VERSION_CONFLICT',
        `Task "${id}" is at version ${existing.current.version}, not ${input.expectedVersion}`,
      )
    }

    const title = bounded(
      requireNonEmpty(input.title ?? existing.current.data.title, 'title'),
      BOUNDS.title,
      'title',
    )
    const description = bounded(
      input.description ?? existing.current.data.description,
      BOUNDS.taskDescription,
      'description',
    )
    const status = input.status ?? existing.current.data.status
    if (!TASK_STATUSES.includes(status)) {
      throw new MemoryError('INVALID_INPUT', `Unknown task status "${status}"`)
    }

    const next: VersionedRecord<TaskData> = {
      id: existing.id,
      previous: existing.current,
      current: {
        version: existing.current.version + 1,
        updatedAt: now(),
        data: { title, description, status },
      },
    }
    await this.writeTask(next)
    return { id: next.id, version: next.current.version, updatedAt: next.current.updatedAt, ...next.current.data }
  }

  async removeTask(id: string, expectedVersion: number): Promise<{ id: string; removalVersion: number }> {
    return this.withLock(this.taskKey(id), async () => {
      const record = await this.readTask(id)
      if (!record) throw new MemoryError('NOT_FOUND', `Task "${id}" does not exist`)
      if (record.removed) throw new MemoryError('REMOVED', `Task "${id}" is already removed`)
      if (expectedVersion !== record.current.version) {
        throw new MemoryError(
          'VERSION_CONFLICT',
          `Task "${id}" is at version ${record.current.version}, not ${expectedVersion}`,
        )
      }
      record.removed = { at: now(), token: randomToken(), version: record.current.version }
      await this.writeTask(record)
      return { id, removalVersion: record.removed.version }
    })
  }

  /**
   * Restore a removed record as a NEW current version, like the original:
   * the old snapshot becomes `previous`, so a client still holding the
   * removal version gets a version conflict on its next write.
   */
  async restoreTask(id: string, restoreVersion: number): Promise<TaskView> {
    return this.withLock(this.taskKey(id), async () => {
      const record = await this.readTask(id)
      if (!record) throw new MemoryError('NOT_FOUND', `Task "${id}" does not exist`)
      if (!record.removed) throw new MemoryError('NOT_REMOVED', `Task "${id}" is not removed`)
      if (record.removed.version !== restoreVersion) {
        throw new MemoryError(
          'VERSION_CONFLICT',
          `Task "${id}" was removed at version ${record.removed.version}, not ${restoreVersion}`,
        )
      }
      const restored: VersionedRecord<TaskData> = {
        id: record.id,
        previous: record.current,
        current: {
          version: record.current.version + 1,
          updatedAt: now(),
          data: record.current.data,
        },
      }
      await this.writeTask(restored)
      return {
        id: restored.id,
        version: restored.current.version,
        updatedAt: restored.current.updatedAt,
        ...restored.current.data,
      }
    })
  }

  async taskHistory(id: string): Promise<{
    id: string
    removed?: { version: number; at: number }
    versions: Array<VersionMeta & { data: TaskData }>
  }> {
    const record = await this.readTask(id)
    if (!record) throw new MemoryError('NOT_FOUND', `Task "${id}" does not exist`)
    const versions: Array<VersionMeta & { data: TaskData }> = [record.current]
    if (record.previous) versions.push(record.previous)
    return {
      id,
      removed: record.removed ? { version: record.removed.version, at: record.removed.at } : undefined,
      versions,
    }
  }

  // ── Knowledge ────────────────────────────────────────────────────────────

  private knowledgeKey(id: string): string {
    return `${KNOWLEDGE_PREFIX}${id}`
  }

  private async readKnowledge(id: string): Promise<VersionedRecord<KnowledgeData> | null> {
    return this.kv.get<VersionedRecord<KnowledgeData>>(this.knowledgeKey(id))
  }

  private async writeKnowledge(record: VersionedRecord<KnowledgeData>): Promise<void> {
    await this.kv.set(this.knowledgeKey(record.id), record)
  }

  private async allKnowledge(): Promise<Array<VersionedRecord<KnowledgeData>>> {
    const keys = await this.kv.list(KNOWLEDGE_PREFIX)
    const records: Array<VersionedRecord<KnowledgeData>> = []
    for (const key of keys) {
      const record = await this.kv.get<VersionedRecord<KnowledgeData>>(key)
      if (record) records.push(record)
    }
    return records
  }

  async knowledgeTopics(): Promise<Array<{ topic: string; entries: number }>> {
    const counts = new Map<string, number>()
    for (const record of await this.allKnowledge()) {
      if (record.removed) continue
      const topic = record.current.data.topic
      counts.set(topic, (counts.get(topic) ?? 0) + 1)
    }
    return [...counts.entries()]
      .map(([topic, entries]) => ({ topic, entries }))
      .sort((a, b) => b.entries - a.entries || a.topic.localeCompare(b.topic))
  }

  async knowledgeList(topic?: string): Promise<KnowledgeView[]> {
    const records = await this.allKnowledge()
    const views: KnowledgeView[] = []
    for (const record of records) {
      if (record.removed) continue
      if (topic && record.current.data.topic !== topic) continue
      views.push({
        id: record.id,
        version: record.current.version,
        updatedAt: record.current.updatedAt,
        ...record.current.data,
      })
    }
    return views.sort((a, b) => a.topic.localeCompare(b.topic) || a.title.localeCompare(b.title))
  }

  async getKnowledge(
    id: string,
    offset = 0,
    limit = 8000,
    version?: number,
  ): Promise<{
    id: string
    version: number
    updatedAt: number
    topic: string
    title: string
    content: string
    total: number
    offset: number
    limit: number
    nextOffset: number | null
  }> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new MemoryError('INVALID_INPUT', 'offset must be a non-negative integer')
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16_000) {
      throw new MemoryError('INVALID_INPUT', 'limit must be an integer between 1 and 16000')
    }
    if (offset > 0 && version == null) {
      throw new MemoryError(
        'VERSION_REQUIRED',
        'version is required for continuation reads (pass the version the read started on)',
      )
    }
    const record = await this.readKnowledge(id)
    if (!record) throw new MemoryError('NOT_FOUND', `Knowledge entry "${id}" does not exist`)
    if (record.removed) {
      throw new MemoryError('REMOVED', `Knowledge entry "${id}" was removed (restorable at version ${record.removed.version})`)
    }
    if (version != null && version !== record.current.version) {
      throw new MemoryError(
        'VERSION_CONFLICT',
        `Knowledge entry "${id}" is at version ${record.current.version}, not ${version}`,
      )
    }
    // Slice by Unicode code point, like the original: offsets and limits are
    // character counts, not UTF-16 code units.
    const characters = Array.from(record.current.data.content)
    if (offset > characters.length) {
      throw new MemoryError('INVALID_INPUT', `offset ${offset} exceeds content length ${characters.length}`)
    }
    const start = offset
    const end = Math.min(characters.length, start + limit)
    return {
      id,
      version: record.current.version,
      updatedAt: record.current.updatedAt,
      topic: record.current.data.topic,
      title: record.current.data.title,
      content: characters.slice(start, end).join(''),
      total: characters.length,
      offset: start,
      limit,
      nextOffset: end < characters.length ? end : null,
    }
  }

  async searchKnowledge(query: string, options?: { topic?: string; limit?: number }): Promise<SearchHit[]> {
    const terms = tokenize(query)
    if (terms.length === 0) return []
    const limit = options?.limit ?? 10
    const hits: SearchHit[] = []

    for (const record of await this.allKnowledge()) {
      if (record.removed) continue
      const { topic, title, content } = record.current.data
      if (options?.topic && topic !== options.topic) continue
      const lowerTitle = title.toLowerCase()
      const lowerTopic = topic.toLowerCase()
      const lowerContent = content.toLowerCase()
      let score = 0
      for (const term of terms) {
        score += countOccurrences(lowerTitle, term) * 4
        score += countOccurrences(lowerTopic, term) * 2
        score += Math.min(countOccurrences(lowerContent, term), 20)
      }
      if (score <= 0) continue
      hits.push({ id: record.id, topic, title, score, excerpt: excerptAround(content, terms) })
    }

    return hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, limit)
  }

  async saveKnowledge(input: {
    id?: string
    topic?: string
    title?: string
    content?: string
    expectedVersion?: number
  }): Promise<KnowledgeView> {
    if (!input.id) {
      if (input.expectedVersion != null) {
        throw new MemoryError('INVALID_INPUT', 'expectedVersion is only valid when updating an existing entry')
      }
      return this.createKnowledge(input)
    }
    return this.withLock(this.knowledgeKey(input.id), () => this.updateKnowledge(input.id!, input))
  }

  private async createKnowledge(input: {
    topic?: string
    title?: string
    content?: string
  }): Promise<KnowledgeView> {
    const topic = bounded(requireNonEmpty(input.topic ?? '', 'topic'), BOUNDS.topic, 'topic')
    const title = bounded(requireNonEmpty(input.title ?? '', 'title'), BOUNDS.title, 'title')
    const content = bounded(requireNonEmpty(input.content ?? '', 'content'), BOUNDS.knowledgeContent, 'content')
    const record: VersionedRecord<KnowledgeData> = {
      id: newId('knowledge'),
      current: { version: 1, updatedAt: now(), data: { topic, title, content } },
    }
    await this.writeKnowledge(record)
    return { id: record.id, version: 1, updatedAt: record.current.updatedAt, ...record.current.data }
  }

  private async updateKnowledge(
    id: string,
    input: { topic?: string; title?: string; content?: string; expectedVersion?: number },
  ): Promise<KnowledgeView> {
    const existing = await this.readKnowledge(id)
    if (!existing) {
      throw new MemoryError('NOT_FOUND', `Knowledge entry "${id}" does not exist`)
    }
    if (existing.removed) {
      throw new MemoryError('REMOVED', `Knowledge entry "${id}" was removed; restore it first`)
    }
    if (input.expectedVersion == null) {
      throw new MemoryError(
        'VERSION_REQUIRED',
        `Updating knowledge "${id}" requires expectedVersion (current is ${existing.current.version})`,
      )
    }
    if (input.expectedVersion !== existing.current.version) {
      throw new MemoryError(
        'VERSION_CONFLICT',
        `Knowledge entry "${id}" is at version ${existing.current.version}, not ${input.expectedVersion}`,
      )
    }

    const topic = bounded(
      requireNonEmpty(input.topic ?? existing.current.data.topic, 'topic'),
      BOUNDS.topic,
      'topic',
    )
    const title = bounded(
      requireNonEmpty(input.title ?? existing.current.data.title, 'title'),
      BOUNDS.title,
      'title',
    )
    const content = bounded(
      requireNonEmpty(input.content ?? existing.current.data.content, 'content'),
      BOUNDS.knowledgeContent,
      'content',
    )

    const next: VersionedRecord<KnowledgeData> = {
      id: existing.id,
      previous: existing.current,
      current: { version: existing.current.version + 1, updatedAt: now(), data: { topic, title, content } },
    }
    await this.writeKnowledge(next)
    return { id: next.id, version: next.current.version, updatedAt: next.current.updatedAt, ...next.current.data }
  }

  async removeKnowledge(
    id: string,
    expectedVersion: number,
  ): Promise<{ id: string; removalVersion: number }> {
    return this.withLock(this.knowledgeKey(id), async () => {
      const record = await this.readKnowledge(id)
      if (!record) throw new MemoryError('NOT_FOUND', `Knowledge entry "${id}" does not exist`)
      if (record.removed) throw new MemoryError('REMOVED', `Knowledge entry "${id}" is already removed`)
      if (expectedVersion !== record.current.version) {
        throw new MemoryError(
          'VERSION_CONFLICT',
          `Knowledge entry "${id}" is at version ${record.current.version}, not ${expectedVersion}`,
        )
      }
      record.removed = { at: now(), token: randomToken(), version: record.current.version }
      await this.writeKnowledge(record)
      return { id, removalVersion: record.removed.version }
    })
  }

  async restoreKnowledge(id: string, restoreVersion: number): Promise<KnowledgeView> {
    return this.withLock(this.knowledgeKey(id), async () => {
      const record = await this.readKnowledge(id)
      if (!record) throw new MemoryError('NOT_FOUND', `Knowledge entry "${id}" does not exist`)
      if (!record.removed) throw new MemoryError('NOT_REMOVED', `Knowledge entry "${id}" is not removed`)
      if (record.removed.version !== restoreVersion) {
        throw new MemoryError(
          'VERSION_CONFLICT',
          `Knowledge entry "${id}" was removed at version ${record.removed.version}, not ${restoreVersion}`,
        )
      }
      const restored: VersionedRecord<KnowledgeData> = {
        id: record.id,
        previous: record.current,
        current: {
          version: record.current.version + 1,
          updatedAt: now(),
          data: record.current.data,
        },
      }
      await this.writeKnowledge(restored)
      return {
        id: restored.id,
        version: restored.current.version,
        updatedAt: restored.current.updatedAt,
        ...restored.current.data,
      }
    })
  }

  async knowledgeHistory(id: string): Promise<{
    id: string
    removed?: { version: number; at: number }
    versions: Array<VersionMeta & { data: KnowledgeData }>
  }> {
    const record = await this.readKnowledge(id)
    if (!record) throw new MemoryError('NOT_FOUND', `Knowledge entry "${id}" does not exist`)
    const versions: Array<VersionMeta & { data: KnowledgeData }> = [record.current]
    if (record.previous) versions.push(record.previous)
    return {
      id,
      removed: record.removed ? { version: record.removed.version, at: record.removed.at } : undefined,
      versions,
    }
  }

  // ── Overview / review / backup ────────────────────────────────────────────

  async overview(): Promise<{
    tasks: Record<TaskStatus, number>
    taskTotal: number
    knowledgeTopics: Array<{ topic: string; entries: number }>
    knowledgeTotal: number
  }> {
    const taskCounts: Record<TaskStatus, number> = {
      todo: 0,
      'in-progress': 0,
      blocked: 0,
      review: 0,
      done: 0,
    }
    for (const task of await this.listTasks()) taskCounts[task.status] += 1
    const topics = await this.knowledgeTopics()
    return {
      tasks: taskCounts,
      taskTotal: Object.values(taskCounts).reduce((a, b) => a + b, 0),
      knowledgeTopics: topics,
      knowledgeTotal: topics.reduce((a, t) => a + t.entries, 0),
    }
  }

  async reviewInventory(page = 0, pageSize = 25): Promise<{
    page: number
    pageSize: number
    total: number
    nextPage: number | null
    entries: Array<{ kind: 'task' | 'knowledge'; id: string; title: string; topic?: string; status?: TaskStatus; version: number; updatedAt: number; removed?: boolean }>
  }> {
    const entries: Array<{
      kind: 'task' | 'knowledge'
      id: string
      title: string
      topic?: string
      status?: TaskStatus
      version: number
      updatedAt: number
      removed?: boolean
    }> = []

    for (const key of await this.kv.list(TASK_PREFIX)) {
      const record = await this.kv.get<VersionedRecord<TaskData>>(key)
      if (!record) continue
      entries.push({
        kind: 'task',
        id: record.id,
        title: record.current.data.title,
        status: record.current.data.status,
        version: record.current.version,
        updatedAt: record.current.updatedAt,
        removed: record.removed ? true : undefined,
      })
    }
    for (const record of await this.allKnowledge()) {
      entries.push({
        kind: 'knowledge',
        id: record.id,
        title: record.current.data.title,
        topic: record.current.data.topic,
        version: record.current.version,
        updatedAt: record.current.updatedAt,
        removed: record.removed ? true : undefined,
      })
    }

    entries.sort((a, b) => b.updatedAt - a.updatedAt)
    const start = Math.max(0, page) * pageSize
    const slice = entries.slice(start, start + pageSize)
    return {
      page,
      pageSize,
      total: entries.length,
      nextPage: start + pageSize < entries.length ? page + 1 : null,
      entries: slice,
    }
  }

  async exportAll(): Promise<{
    exportedAt: number
    format: 'hivekeep-froggy-memory'
    formatVersion: 1
    tasks: Array<VersionedRecord<TaskData>>
    knowledge: Array<VersionedRecord<KnowledgeData>>
  }> {
    const tasks: Array<VersionedRecord<TaskData>> = []
    for (const key of await this.kv.list(TASK_PREFIX)) {
      const record = await this.kv.get<VersionedRecord<TaskData>>(key)
      if (record) tasks.push(record)
    }
    return {
      exportedAt: now(),
      format: 'hivekeep-froggy-memory',
      formatVersion: 1,
      tasks,
      knowledge: await this.allKnowledge(),
    }
  }
}
