// Vitest config for kimaki. KIMAKI_VITEST=1 silences the logger unless
// KIMAKI_TEST_LOGS=1. E2E files spawn their own isolated OpenCode server, so
// files can run in parallel forks without sharing any state.
//
// Each e2e file costs one OpenCode server (~400 MB, CPU-heavy cold start),
// a bot and a Discord twin. One fork per CPU starts them all at once and the
// machine thrashes: waits time out on a busy machine, not on slow code. So
// forks are capped (KIMAKI_TEST_WORKERS overrides). testTimeout stays above
// the 10s waitFor clamp so a slow wait fails with its own label.

import os from 'node:os'
import path from 'node:path'
import { defineConfig } from 'vitest/config'
import { ownTmp } from './src/test/run-tmp.ts'

ownTmp()

const workers = Number(process.env['KIMAKI_TEST_WORKERS']) || Number(process.env['VITEST_MAX_WORKERS']) || Math.max(2, Math.floor(os.availableParallelism() / 4))

const patience = Number(process.env['KIMAKI_TEST_PATIENCE']) || 1

export default defineConfig({
  test: {
    testTimeout: 30_000 * patience,
    hookTimeout: 60_000 * patience,
    env: {
      KIMAKI_VITEST: '1',
      OPENAI_API_KEY: '',
      GEMINI_API_KEY: '',
      KIMAKI_WHISPER_URL: '',
      KIMAKI_TERMINAL_SWITCH: path.join(os.tmpdir(), 'terminal-switch', 'terminal.json'),
    },
    pool: 'forks',
    maxWorkers: workers,
    minWorkers: 1,
  },
})
