/**
 * hivekeep-froggy — multi-agent orchestration, durable project memory, and
 * general-purpose tools for Hivekeep, guided by Extreme Programming.
 *
 * A port of opencode-froggy (MIT) to the Hivekeep plugin SDK. See README.md
 * for the feature mapping and for what cannot be ported.
 */

import type { PluginContext, PluginExports } from '@hivekeep/sdk'
import { ProjectMemory } from './src/memory/store'
import { createMemoryTools } from './src/memory/tools'
import { DEFAULT_REMINDER, OrchestratorLoops } from './src/orchestration/loops'
import { createOrchestrationTools } from './src/orchestration/tools'
import { createGuideTools } from './src/guides/tools'
import { createGitingestTool } from './src/tools/gitingest'
import { createPdfToMarkdownTool } from './src/tools/pdf-to-markdown'

export interface FroggyConfig {
  loopIntervalMinutes?: number
  loopReminder?: string
  memoryWriterAgentIds?: string
}

/**
 * The `agents` capability exists in current Hivekeep releases but not in every
 * published @hivekeep/sdk version, so it is declared structurally here and
 * intersected with the SDK context. The host provides it at runtime.
 */
interface AgentMessaging {
  enqueueMessage(params: {
    agentId: string
    content: string
    sourceLabel?: string
  }): Promise<{ queueItemId: string }>
}

type FroggyContext = PluginContext<FroggyConfig> & { agents: AgentMessaging }

function parseAgentIds(value: string | undefined): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
}

function clampInterval(value: number | undefined): number {
  if (!value || !Number.isFinite(value)) return 10
  return Math.min(35791, Math.max(1, Math.round(value)))
}

export default function hivekeepFroggy(ctx: FroggyContext): PluginExports {
  const memory = new ProjectMemory(ctx.storage)

  const loops = new OrchestratorLoops({
    storage: ctx.storage,
    enqueue: async (agentId, content) => {
      await ctx.agents.enqueueMessage({ agentId, content, sourceLabel: 'froggy' })
    },
    log: (message) => ctx.log.warn(message),
  })

  const writerIds = parseAgentIds(ctx.config.memoryWriterAgentIds)
  const canWrite = writerIds.length > 0 ? (agentId: string) => writerIds.includes(agentId) : undefined

  const intervalMinutes = clampInterval(ctx.config.loopIntervalMinutes)
  const reminder = ctx.config.loopReminder?.trim() || DEFAULT_REMINDER

  ctx.log.info(
    { intervalMinutes, writerGate: writerIds.length > 0 },
    'hivekeep-froggy loaded',
  )

  return {
    tools: {
      ...createMemoryTools(memory, { canWrite }),
      ...createOrchestrationTools(loops, { intervalMinutes, reminder }),
      ...createGuideTools(),
      gitingest: createGitingestTool(ctx.http),
      pdf_to_markdown: createPdfToMarkdownTool(),
    },

    async activate() {
      const restored = await loops.restore()
      if (restored > 0) ctx.log.info({ restored }, 'orchestrator loops restored')
    },

    async deactivate() {
      loops.shutdown()
    },
  }
}
