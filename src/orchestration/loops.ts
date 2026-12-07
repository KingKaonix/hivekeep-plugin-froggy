/**
 * Orchestrator loops for Hivekeep.
 *
 * opencode-froggy's coordination loop keeps sustained work moving by
 * re-prompting an agent periodically. In Hivekeep the equivalent primitive
 * is the Agent queue: `ctx.agents.enqueueMessage()` wakes an Agent with a
 * message, exactly like an incoming webhook. This module owns the timers,
 * persists their state in the plugin KV store, and restores them when the
 * plugin is reactivated.
 */

export interface LoopKV {
  get<T = unknown>(key: string): Promise<T | null>
  set<T = unknown>(key: string, value: T): Promise<void>
  delete(key: string): Promise<void>
  list(prefix?: string): Promise<string[]>
}

export interface LoopRecord {
  agentId: string
  objective?: string
  intervalMinutes: number
  reminder: string
  startedAt: number
  lastTickAt?: number
  ticks: number
}

export interface LoopHost {
  storage: LoopKV
  enqueue(agentId: string, content: string): Promise<void>
  log?: (message: string) => void
  now?: () => number
}

export class LoopError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'LoopError'
    this.code = code
  }
}

const LOOP_PREFIX = 'loop:'
const MIN_INTERVAL_MINUTES = 1
const MAX_INTERVAL_MINUTES = 35791

export const DEFAULT_REMINDER = `Periodic coordination check:
- Check current worker/background activity, new results, pending reviews, and blockers.
- Reconcile meaningful changes with the reference backlog and verify updates were saved.
- Unblock stalled work or advance the next useful action toward the objective.`

export class OrchestratorLoops {
  private timers = new Map<string, ReturnType<typeof setInterval>>()
  private records = new Map<string, LoopRecord>()

  constructor(private readonly host: LoopHost) {}

  private now(): number {
    return this.host.now?.() ?? Date.now()
  }

  private key(agentId: string): string {
    return `${LOOP_PREFIX}${agentId}`
  }

  private schedule(record: LoopRecord): void {
    const existing = this.timers.get(record.agentId)
    if (existing) clearInterval(existing)
    const timer = setInterval(() => {
      void this.tick(record.agentId).catch((error) => {
        this.host.log?.(`orchestrator loop tick failed for ${record.agentId}: ${String(error)}`)
      })
    }, record.intervalMinutes * 60_000)
    // Never keep the Hivekeep process alive just because a loop is scheduled.
    ;(timer as { unref?: () => void }).unref?.()
    this.timers.set(record.agentId, timer)
  }

  async start(input: {
    agentId: string
    objective?: string
    intervalMinutes: number
    reminder?: string
  }): Promise<LoopRecord> {
    const agentId = input.agentId.trim()
    if (!agentId) throw new LoopError('INVALID_INPUT', 'agentId must not be empty')
    const intervalMinutes = Math.round(input.intervalMinutes)
    if (
      !Number.isFinite(intervalMinutes) ||
      intervalMinutes < MIN_INTERVAL_MINUTES ||
      intervalMinutes > MAX_INTERVAL_MINUTES
    ) {
      throw new LoopError(
        'INVALID_INPUT',
        `intervalMinutes must be between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}`,
      )
    }

    const existing = this.records.get(agentId) ?? (await this.host.storage.get<LoopRecord>(this.key(agentId)))
    const record: LoopRecord = {
      agentId,
      objective: input.objective?.trim() || existing?.objective,
      intervalMinutes,
      reminder: input.reminder?.trim() || existing?.reminder || DEFAULT_REMINDER,
      startedAt: existing?.startedAt ?? this.now(),
      lastTickAt: existing?.lastTickAt,
      ticks: existing?.ticks ?? 0,
    }

    await this.host.storage.set(this.key(agentId), record)
    this.records.set(agentId, record)
    this.schedule(record)
    return record
  }

  async stop(agentId: string): Promise<boolean> {
    const timer = this.timers.get(agentId)
    if (timer) clearInterval(timer)
    this.timers.delete(agentId)
    const existed = this.records.delete(agentId) || (await this.host.storage.get(this.key(agentId))) != null
    await this.host.storage.delete(this.key(agentId))
    return existed
  }

  async status(agentId?: string): Promise<LoopRecord[]> {
    if (agentId) {
      const record = this.records.get(agentId) ?? (await this.host.storage.get<LoopRecord>(this.key(agentId)))
      return record ? [record] : []
    }
    const keys = await this.host.storage.list(LOOP_PREFIX)
    const records: LoopRecord[] = []
    for (const key of keys) {
      const record = await this.host.storage.get<LoopRecord>(key)
      if (record) records.push(record)
    }
    return records.sort((a, b) => a.startedAt - b.startedAt)
  }

  /** Enqueue one reminder immediately and record the tick. */
  async tick(agentId: string): Promise<LoopRecord | null> {
    const record = this.records.get(agentId) ?? (await this.host.storage.get<LoopRecord>(this.key(agentId)))
    if (!record) return null
    await this.host.enqueue(agentId, record.reminder)
    const updated: LoopRecord = { ...record, lastTickAt: this.now(), ticks: record.ticks + 1 }
    this.records.set(agentId, updated)
    await this.host.storage.set(this.key(agentId), updated)
    return updated
  }

  /** Reload persisted loops at plugin activation. */
  async restore(): Promise<number> {
    const records = await this.status()
    for (const record of records) {
      this.records.set(record.agentId, record)
      this.schedule(record)
    }
    return records.length
  }

  shutdown(): void {
    for (const timer of this.timers.values()) clearInterval(timer)
    this.timers.clear()
    this.records.clear()
  }
}
