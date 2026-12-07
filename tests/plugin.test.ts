import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import plugin from '../index'
import type { KV } from '../src/memory/store'

class MemoryKV implements KV {
  map = new Map<string, unknown>()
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

function makeContext(config: Record<string, unknown> = {}) {
  const storage = new MemoryKV()
  const enqueued: Array<{ agentId: string; content: string }> = []
  const ctx = {
    config,
    log: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    storage,
    http: { fetch: async () => new Response('{}') },
    vault: {
      getSecret: async () => null,
      setSecret: async () => {},
      deleteSecret: async () => {},
      listKeys: async () => [],
    },
    manifest: { name: 'hivekeep-froggy', version: '0.1.0' },
    cards: { emit: async () => ({ messageId: 'm', cardInstanceId: 'c' }), update: async () => {} },
    oauth: { getAccessToken: async () => null },
    agents: {
      enqueueMessage: async (params: { agentId: string; content: string }) => {
        enqueued.push({ agentId: params.agentId, content: params.content })
        return { queueItemId: 'q' }
      },
    },
    routes: { publicUrl: (path: string) => `http://localhost/api/plugin-hooks/hivekeep-froggy${path}` },
  }
  return { ctx, storage, enqueued }
}

function exec(agentId = 'agent-1') {
  return { agentId, isSubAgent: false }
}

describe('plugin wiring', () => {
  it('registers the ported tools', () => {
    const { ctx } = makeContext()
    const exports = plugin(ctx as never)
    expect(Object.keys(exports.tools!).sort()).toEqual([
      'froggy_guide',
      'gitingest',
      'knowledge',
      'memory_backup',
      'memory_overview',
      'memory_review',
      'orchestrator_loop_start',
      'orchestrator_loop_status',
      'orchestrator_loop_stop',
      'orchestrator_loop_tick',
      'pdf_to_markdown',
      'task_board',
    ])
  })

  it('runs the memory tools through the plugin entry', async () => {
    const { ctx } = makeContext()
    const exports = plugin(ctx as never)
    const taskBoard = exports.tools!.task_board!.create(exec())
    const saved = await taskBoard.execute!({
      action: 'save',
      title: 'Port froggy',
      description: 'Bring project memory to Hivekeep',
      status: 'in-progress',
    })
    expect(saved).toContain('Saved task')
    const list = await taskBoard.execute!({ action: 'list' })
    expect(list).toContain('Port froggy')
  })

  it('enforces the optional writer gate', async () => {
    const { ctx } = makeContext({ memoryWriterAgentIds: 'agent-1' })
    const exports = plugin(ctx as never)
    const denied = exports.tools!.task_board!.create(exec('agent-2'))
    await expect(denied.execute!({ action: 'save', title: 'nope' })).rejects.toMatchObject({
      code: 'WRITE_DENIED',
    })
    const allowed = exports.tools!.task_board!.create(exec('agent-1'))
    await expect(allowed.execute!({ action: 'save', title: 'yes' })).resolves.toContain('Saved task')
  })

  it('runs knowledge tools through the plugin entry', async () => {
    const { ctx } = makeContext()
    const exports = plugin(ctx as never)
    const knowledge = exports.tools!.knowledge!.create(exec())
    const saved = await knowledge.execute!({
      action: 'save',
      topic: 'architecture',
      title: 'Memory lives in KV',
      content: 'Project memory is stored in ctx.storage.',
    })
    expect(saved).toContain('Saved knowledge')
    const search = await knowledge.execute!({ action: 'search', query: 'storage' })
    expect(search).toContain('Memory lives in KV')
  })

  it('writes a verified memory backup without overwriting', async () => {
    const { ctx } = makeContext({ memoryWriterAgentIds: 'agent-1' })
    const exports = plugin(ctx as never)
    const board = exports.tools!.task_board!.create(exec('agent-1'))
    await board.execute!({ action: 'save', title: 'backup me' })

    const dir = mkdtempSync(join(tmpdir(), 'froggy-backup-'))
    const target = join(dir, 'memory.json')
    try {
      const backup = exports.tools!.memory_backup!.create(exec('agent-1'))
      const result = await backup.execute!({ path: target })
      expect(result).toContain('tasks: 1')
      const parsed = JSON.parse(readFileSync(target, 'utf8'))
      expect(parsed.format).toBe('hivekeep-froggy-memory')
      expect(parsed.tasks).toHaveLength(1)
      await expect(backup.execute!({ path: target })).rejects.toMatchObject({
        code: 'ALREADY_EXISTS',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('serves bundled guides', async () => {
    const { ctx } = makeContext()
    const exports = plugin(ctx as never)
    const guide = exports.tools!.froggy_guide!.create(exec())
    expect(await guide.execute!({ resource: 'tdd' })).toContain('Test-Driven')
    const index = await guide.execute!({})
    expect(index).toContain('orchestrator (agent)')
  })

  it('restores loops on activate and enqueues on tick', async () => {
    const { ctx, enqueued } = makeContext({ loopIntervalMinutes: 1 })
    const exports = plugin(ctx as never)
    await exports.activate!()
    const start = exports.tools!.orchestrator_loop_start!.create(exec())
    await start.execute!({ objective: 'finish the port' })
    const tick = exports.tools!.orchestrator_loop_tick!.create(exec())
    await tick.execute!({})
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]!.agentId).toBe('agent-1')
    await exports.deactivate!()
  })
})
