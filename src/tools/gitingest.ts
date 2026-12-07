/**
 * `gitingest` — port of opencode-froggy's tool. Sends a repository URL to
 * gitingest.com and returns summary + tree + concatenated content.
 *
 * Requires the manifest permission `http:gitingest.com`.
 */

import { tool, z, type ToolRegistration } from '@hivekeep/sdk'

export interface HttpLike {
  fetch(url: string, init?: RequestInit): Promise<Response>
}

interface IngestResponse {
  summary?: string
  tree?: string
  content?: string
}

export function createGitingestTool(http: HttpLike): ToolRegistration {
  return {
    availability: ['main', 'sub-agent'],
    label: 'Git ingest',
    create: () =>
      tool({
        description:
          'Fetch a GitHub repository’s full content (summary, file tree and file contents) through gitingest. Useful before planning changes in an unfamiliar codebase.',
        inputSchema: z.object({
          url: z.string().describe('Repository URL, e.g. https://github.com/owner/repo'),
          maxFileSize: z.number().int().min(0).optional().describe('Max bytes per file (default 50000)'),
          pattern: z.string().optional().describe('Glob pattern applied to paths'),
          patternType: z
            .enum(['include', 'exclude'])
            .optional()
            .describe('Whether the pattern includes or excludes matching paths'),
        }),
        execute: async ({ url, maxFileSize, pattern, patternType }) => {
          const response = await http.fetch('https://gitingest.com/api/ingest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              input_text: url,
              max_file_size: maxFileSize ?? 50000,
              pattern: pattern ?? '',
              pattern_type: patternType ?? 'exclude',
            }),
          })
          if (!response.ok) {
            throw new Error(`gitingest failed: HTTP ${response.status} ${response.statusText}`)
          }
          const data = (await response.json()) as IngestResponse
          return [data.summary, data.tree, data.content].filter(Boolean).join('\n\n')
        },
      }),
  }
}
