/**
 * Orchestrator loop tools, ported from opencode-froggy's coordination loop
 * (`start-orchestrator-loop`, `stop-orchestrator-loop`, `orchestrator-status`).
 */

import { tool, z, type ToolRegistration } from '@hivekeep/sdk'
import type { OrchestratorLoops } from './loops'

const availability = ['main'] as const

export function createOrchestrationTools(
  loops: OrchestratorLoops,
  defaults: { intervalMinutes: number; reminder: string },
): Record<string, ToolRegistration> {
  return {
    orchestrator_loop_start: {
      availability: [...availability],
      label: 'Start orchestrator loop',
      create: (execCtx) =>
        tool({
          description:
            'Start a periodic reminder loop for this Agent. On each tick the reminder is enqueued as a new message, keeping sustained work moving. The loop persists across restarts until stopped.',
          inputSchema: z.object({
            objective: z
              .string()
              .min(1)
              .describe('What the loop is driving toward. Shown in status and kept across restarts.'),
            interval_minutes: z
              .number()
              .int()
              .min(1)
              .max(35791)
              .optional()
              .describe(`Minutes between ticks (default ${defaults.intervalMinutes})`),
            reminder: z
              .string()
              .optional()
              .describe('Message enqueued on each tick. Defaults to the plugin configuration.'),
          }),
          execute: async ({ objective, interval_minutes, reminder }) => {
            const record = await loops.start({
              agentId: execCtx.agentId,
              objective,
              intervalMinutes: interval_minutes ?? defaults.intervalMinutes,
              reminder: reminder ?? defaults.reminder,
            })
            return `Orchestrator loop started for agent \`${record.agentId}\` every ${record.intervalMinutes} min (ticks so far: ${record.ticks}).`
          },
        }),
    },

    orchestrator_loop_tick: {
      availability: [...availability],
      label: 'Tick orchestrator loop now',
      create: (execCtx) =>
        tool({
          description:
            'Enqueue the loop reminder immediately, without waiting for the next interval.',
          inputSchema: z.object({}),
          execute: async () => {
            const record = await loops.tick(execCtx.agentId)
            if (!record) return 'No orchestrator loop is running for this agent.'
            return `Ticked the loop for \`${record.agentId}\` (total ticks: ${record.ticks}).`
          },
        }),
    },

    orchestrator_loop_stop: {
      availability: [...availability],
      label: 'Stop orchestrator loop',
      create: (execCtx) =>
        tool({
          description: 'Stop the orchestrator loop for this Agent and forget its schedule.',
          inputSchema: z.object({}),
          execute: async () => {
            const stopped = await loops.stop(execCtx.agentId)
            return stopped ? 'Orchestrator loop stopped.' : 'No orchestrator loop was running.'
          },
        }),
    },

    orchestrator_loop_status: {
      availability: [...availability],
      readOnly: true,
      concurrencySafe: true,
      label: 'Orchestrator loop status',
      create: (execCtx) =>
        tool({
          description: 'Show the orchestrator loop state for this Agent.',
          inputSchema: z.object({}),
          execute: async () => {
            const [record] = await loops.status(execCtx.agentId)
            if (!record) return 'No orchestrator loop is running for this agent.'
            return [
              '# Orchestrator loop',
              `- agent: \`${record.agentId}\``,
              record.objective ? `- objective: ${record.objective}` : '',
              `- interval: ${record.intervalMinutes} min`,
              `- ticks: ${record.ticks}`,
              `- started: ${new Date(record.startedAt).toISOString()}`,
              record.lastTickAt ? `- last tick: ${new Date(record.lastTickAt).toISOString()}` : '- last tick: never',
              `- reminder: ${record.reminder}`,
            ]
              .filter(Boolean)
              .join('\n')
          },
        }),
    },
  }
}
