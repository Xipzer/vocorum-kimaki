import path from 'node:path'

export function gitSocket(dataDir: string): string | null {
  const at = path.join(dataDir, 'git.sock')
  return process.platform === 'win32' || Buffer.byteLength(at) > 100 ? null : at
}

export function gitTrace(dataDir: string): Record<string, string> {
  const at = gitSocket(dataDir)
  return at && !process.env['GIT_TRACE2_EVENT'] ? { GIT_TRACE2_EVENT: `af_unix:${at}`, GIT_TRACE2_ENV_VARS: 'OPENCODE_SESSION_ID' } : {}
}
