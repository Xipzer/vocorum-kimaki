import path from 'node:path'

import { readState, saveState } from './fork-state.ts'

export type Bound = { directory: string; made: boolean }
type State = { root?: string; bound?: Record<string, Bound> }

const file = (dataDir: string) => path.join(dataDir, 'hub-projects.json')

export function hubProjects(dataDir: string): State {
  try {
    return readState(file(dataDir)) as State
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

export const boundChannel = (dataDir: string, channelId: string): Bound | null => hubProjects(dataDir).bound?.[channelId] ?? null

export function keepBound(dataDir: string, channelId: string, value: Bound | null) {
  const state = hubProjects(dataDir)
  const { [channelId]: _, ...others } = state.bound ?? {}
  saveState(file(dataDir), { ...state, bound: value ? { ...others, [channelId]: value } : others })
}

export const keepProjectsRoot = (dataDir: string, root: string) => saveState(file(dataDir), { ...hubProjects(dataDir), root })
