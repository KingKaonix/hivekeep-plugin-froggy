import { describe, expect, it } from 'bun:test'
import {
  OrchestratorLoops,
  DEFAULT_REMINDER,
  type LoopKV,
  type LoopRecord,
} from '../src/orchestration/loops'

class MemoryKV implements LoopKV {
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

function makeHost() {
  const storage = new MemoryKV()
  const enqueued: Array<{ agentId: string; content: string }> = []
  const host = {
    storage,
    enqueue: async (agentId: string, content: string) => {
      enqueued.push({ agentId, content })
    },
    now: () => 1_000,
  }
  return { host, storage, enqueued }
}

describe('orchestrator loops', () => {
  it('starts, persists and restores a loop', async () => {
    const { host, storage } = makeHost()
    const loops = new OrchestratorLoops(host)
    const record = await loops.start({ agentId: 'agent-1', intervalMinutes: 5 })
    expect(record.intervalMinutes).toBe(5)
    expect(record.reminder).toBe(DEFAULT_REMINDER)
    expect(await storage.get('loop:agent-1')).toBeTruthy()

    loops.shutdown()
    const revived = new OrchestratorLoops(host)
    expect(await revived.restore()).toBe(1)
    expect(await revived.status('agent-1')).toHaveLength(1)
    revived.shutdown()
  })

  it('ticks the queue and tracks the count', async () => {
    const { host, enqueued } = makeHost()
    const loops = new OrchestratorLoops(host)
    await loops.start({ agentId: 'agent-1', intervalMinutes: 1, reminder: 'keep going' })
    const ticked = await loops.tick('agent-1')
    expect(ticked?.ticks).toBe(1)
    expect(enqueued).toEqual([{ agentId: 'agent-1', content: 'keep going' }])
    loops.shutdown()
  })

  it('stops and removes the persisted loop', async () => {
    const { host, storage } = makeHost()
    const loops = new OrchestratorLoops(host)
    await loops.start({ agentId: 'agent-1', intervalMinutes: 1 })
    expect(await loops.stop('agent-1')).toBe(true)
    expect(await storage.get('loop:agent-1')).toBeNull()
    expect(await loops.status()).toHaveLength(0)
    loops.shutdown()
  })

  it('validates the interval', async () => {
    const { host } = makeHost()
    const loops = new OrchestratorLoops(host)
    await expect(loops.start({ agentId: 'a', intervalMinutes: 0 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(loops.start({ agentId: 'a', intervalMinutes: 40000 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    loops.shutdown()
  })
})
