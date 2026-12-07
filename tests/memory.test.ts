import { describe, expect, it } from 'bun:test'
import {
  ProjectMemory,
  MemoryError,
  type KV,
} from '../src/memory/store'

class MemoryKV implements KV {
  private map = new Map<string, unknown>()

  async get<T = unknown>(key: string): Promise<T | null> {
    const value = this.map.get(key)
    return value === undefined ? null : (structuredClone(value) as T)
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    this.map.set(key, structuredClone(value))
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key)
  }

  async list(prefix = ''): Promise<string[]> {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort()
  }
}

function store(): ProjectMemory {
  return new ProjectMemory(new MemoryKV())
}

describe('task board', () => {
  it('creates a task at version 1', async () => {
    const memory = store()
    const task = await memory.saveTask({ title: 'Port memory', description: 'Move froggy memory to KV' })
    expect(task.version).toBe(1)
    expect(task.status).toBe('todo')
    expect(task.id).toStartWith('task_')
    expect(await memory.listTasks()).toHaveLength(1)
  })

  it('requires the current version to update and keeps one previous version', async () => {
    const memory = store()
    const created = await memory.saveTask({ title: 'A', description: 'first' })

    await expect(
      memory.saveTask({ id: created.id, title: 'A2', description: 'second', status: 'in-progress' }),
    ).rejects.toMatchObject({ code: 'VERSION_REQUIRED' })

    await expect(
      memory.saveTask({ id: created.id, title: 'A2', description: 'second', expectedVersion: 9 }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })

    const updated = await memory.saveTask({
      id: created.id,
      title: 'A2',
      description: 'second',
      status: 'in-progress',
      expectedVersion: 1,
    })
    expect(updated.version).toBe(2)
    expect(updated.status).toBe('in-progress')

    const history = await memory.taskHistory(created.id)
    expect(history.versions.map((v) => v.version)).toEqual([2, 1])
    expect(history.versions[1]!.data.title).toBe('A')
  })

  it('removes with a version and restores from the removal version', async () => {
    const memory = store()
    const task = await memory.saveTask({ title: 'Remove me' })

    await expect(memory.removeTask(task.id, 2)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
    const removal = await memory.removeTask(task.id, 1)
    expect(removal.removalVersion).toBe(1)
    expect(await memory.listTasks()).toHaveLength(0)
    await expect(memory.getTask(task.id)).rejects.toMatchObject({ code: 'REMOVED' })

    await expect(memory.restoreTask(task.id, 9)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
    const restored = await memory.restoreTask(task.id, 1)
    expect(restored.title).toBe('Remove me')
    expect(restored.version).toBe(2)
    expect(await memory.listTasks()).toHaveLength(1)
    // The pre-removal version is stale once restored.
    await expect(
      memory.saveTask({ id: task.id, title: 'stale', expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
  })

  it('serializes concurrent writers so the version check cannot be bypassed', async () => {
    const memory = store()
    const task = await memory.saveTask({ title: 'race' })
    const results = await Promise.allSettled([
      memory.saveTask({ id: task.id, title: 'first', expectedVersion: 1 }),
      memory.saveTask({ id: task.id, title: 'second', expectedVersion: 1 }),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected')
    expect(rejected).toBeDefined()
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: 'VERSION_CONFLICT' })
    const final = await memory.getTask(task.id)
    expect(final.version).toBe(2)
  })

  it('filters tasks by status', async () => {
    const memory = store()
    await memory.saveTask({ title: 'one', status: 'todo' })
    await memory.saveTask({ title: 'two', status: 'done' })
    expect(await memory.listTasks('done')).toHaveLength(1)
  })

  it('supports partial updates that keep untouched fields', async () => {
    const memory = store()
    const created = await memory.saveTask({ title: 'keep', description: 'original', status: 'review' })
    const updated = await memory.saveTask({ id: created.id, status: 'done', expectedVersion: 1 })
    expect(updated.title).toBe('keep')
    expect(updated.description).toBe('original')
    expect(updated.status).toBe('done')
  })
})

describe('knowledge', () => {
  it('saves, searches with rank and returns slices', async () => {
    const memory = store()
    const entry = await memory.saveKnowledge({
      topic: 'architecture',
      title: 'Plugin memory uses KV',
      content: 'The Hivekeep plugin stores project memory in ctx.storage under task: and knowledge: keys.',
    })
    await memory.saveKnowledge({
      topic: 'tooling',
      title: 'Bun test',
      content: 'Run bun test from the plugin directory.',
    })

    const hits = await memory.searchKnowledge('hivekeep storage')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.id).toBe(entry.id)
    expect(hits[0]!.excerpt).toContain('Hivekeep')

    const page = await memory.getKnowledge(entry.id, 0, 20)
    expect(page.content).toHaveLength(20)
    expect(page.nextOffset).toBe(20)
    await expect(memory.getKnowledge(entry.id, page.nextOffset!, 10_000)).rejects.toMatchObject({
      code: 'VERSION_REQUIRED',
    })
    const rest = await memory.getKnowledge(entry.id, page.nextOffset!, 10_000, page.version)
    expect(rest.nextOffset).toBeNull()
    expect(page.content + rest.content).toBe(
      'The Hivekeep plugin stores project memory in ctx.storage under task: and knowledge: keys.',
    )
  })

  it('lists topics and filters search by topic', async () => {
    const memory = store()
    await memory.saveKnowledge({ topic: 'a', title: 'one', content: 'alpha' })
    await memory.saveKnowledge({ topic: 'a', title: 'two', content: 'beta' })
    await memory.saveKnowledge({ topic: 'b', title: 'three', content: 'alpha' })

    expect(await memory.knowledgeTopics()).toEqual([
      { topic: 'a', entries: 2 },
      { topic: 'b', entries: 1 },
    ])
    const hits = await memory.searchKnowledge('alpha', { topic: 'b' })
    expect(hits).toHaveLength(1)
    expect(hits[0]!.topic).toBe('b')
  })

  it('removes and restores by version', async () => {
    const memory = store()
    const entry = await memory.saveKnowledge({ topic: 't', title: 'x', content: 'y' })
    const removal = await memory.removeKnowledge(entry.id, 1)
    expect(removal.removalVersion).toBe(1)
    await expect(memory.getKnowledge(entry.id)).rejects.toMatchObject({ code: 'REMOVED' })
    const restored = await memory.restoreKnowledge(entry.id, 1)
    expect(restored.title).toBe('x')
    expect(restored.version).toBe(2)
  })
})

describe('overview, review and backup', () => {
  it('counts tasks and knowledge', async () => {
    const memory = store()
    await memory.saveTask({ title: 'a', status: 'todo' })
    await memory.saveTask({ title: 'b', status: 'done' })
    await memory.saveKnowledge({ topic: 't', title: 'k', content: 'c' })
    const overview = await memory.overview()
    expect(overview.tasks.todo).toBe(1)
    expect(overview.tasks.done).toBe(1)
    expect(overview.taskTotal).toBe(2)
    expect(overview.knowledgeTotal).toBe(1)
  })

  it('paginates the review inventory', async () => {
    const memory = store()
    for (let i = 0; i < 5; i++) await memory.saveTask({ title: `t${i}` })
    const page0 = await memory.reviewInventory(0, 3)
    expect(page0.entries).toHaveLength(3)
    expect(page0.nextPage).toBe(1)
    const page1 = await memory.reviewInventory(1, 3)
    expect(page1.entries).toHaveLength(2)
    expect(page1.nextPage).toBeNull()
  })

  it('exports removed records with their retained version', async () => {
    const memory = store()
    const task = await memory.saveTask({ title: 'gone' })
    await memory.removeTask(task.id, 1)
    const backup = await memory.exportAll()
    expect(backup.format).toBe('hivekeep-froggy-memory')
    expect(backup.tasks).toHaveLength(1)
    expect(backup.tasks[0]!.removed?.version).toBe(1)
  })
})

describe('validation', () => {
  it('rejects empty titles and unknown statuses', async () => {
    const memory = store()
    await expect(memory.saveTask({ title: '   ' })).rejects.toBeInstanceOf(MemoryError)
    await expect(
      memory.saveTask({ title: 'x', status: 'nope' as never }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('rejects over-long fields instead of silently truncating them', async () => {
    const memory = store()
    await expect(memory.saveTask({ title: 'x'.repeat(201) })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(
      memory.saveKnowledge({ topic: 't', title: 'k', content: 'c'.repeat(200_001) }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('rejects expectedVersion when creating a record', async () => {
    const memory = store()
    await expect(memory.saveTask({ title: 'x', expectedVersion: 1 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })
})
