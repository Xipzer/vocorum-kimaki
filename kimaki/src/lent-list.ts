import { ConfigError } from './errors.ts'

export const LENT_PROVIDER = 'lent-'
export type LentModel = { id: string; name: string; url: string; key: string; tokens: number }
export const isLent = (model: { providerID: string } | null | undefined): boolean => Boolean(model?.providerID.startsWith(LENT_PROVIDER))

export const LENT_NOTE = 'It runs on a friend\'s computer: all that is said and read in such a session goes there, its helpers and title included.'
export const notByAgents = (model: { providerID: string } | null | undefined) =>
  isLent(model) ? new ConfigError({ reason: 'A friend\'s lent model is picked only by the user himself, with /model in the thread, as all that is said there goes to the friend\'s computer.' }) : null
