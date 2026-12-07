/**
 * __NAME__ — __DESCRIPTION__
 *
 * Scaffolded from templates/plugin. See plugins/README.md for how this plugin
 * is installed (npm marketplace, or its own Git repository).
 */

import { tool, z, type PluginContext, type PluginExports } from '@hivekeep/sdk'

export default function (ctx: PluginContext): PluginExports {
  ctx.log.info('__NAME__ loaded')

  return {
    tools: {
      hello: {
        availability: ['main', 'sub-agent'],
        readOnly: true,
        concurrencySafe: true,
        label: 'Hello',
        create: () =>
          tool({
            description: 'Say hello.',
            inputSchema: z.object({ name: z.string().describe('Who to greet') }),
            execute: async ({ name }) => `Hello, ${name}! From __NAME__.`,
          }),
      },
    },
  }
}
