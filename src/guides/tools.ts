/**
 * `froggy_guide` exposes the bundled agent personas and skills. Hivekeep has
 * no command/skill registry, so these are delivered as on-demand text.
 */

import { tool, z, type ToolRegistration } from '@hivekeep/sdk'
import { guideNames, listGuides, readGuide } from './resources'

export function createGuideTools(): Record<string, ToolRegistration> {
  return {
    froggy_guide: {
      availability: ['main', 'sub-agent'],
      readOnly: true,
      concurrencySafe: true,
      label: 'Froggy guide',
      create: () =>
        tool({
          description:
            'Read a bundled Froggy agent persona or skill (Extreme Programming, TDD, backlog management, memory curation, …). Use it to adopt a role or load a working practice on demand.',
          inputSchema: z.object({
            resource: z
              .enum(guideNames())
              .optional()
              .describe('Guide name. Omit to list what is available.'),
          }),
          execute: async ({ resource }) => {
            if (!resource) {
              return [
                '# Froggy guides',
                ...listGuides().map((entry) => `- ${entry.name} (${entry.kind})`),
              ].join('\n')
            }
            const guide = readGuide(resource)
            if (!guide) {
              const available = listGuides()
                .map((entry) => `- ${entry.name} (${entry.kind})`)
                .join('\n')
              return `Unknown guide "${resource}". Available:\n${available}`
            }
            return [
              `# Froggy ${guide.kind}: ${guide.name}`,
              '',
              guide.content.trim(),
            ].join('\n')
          },
        }),
    },
  }
}
