import type { Bot } from './bot.ts'

export type Finished = { finished: boolean; asked: boolean }

export async function loginFinished(_bot: Bot, _credentialID: string, _options: { now?: boolean } = {}): Promise<Finished> {
  return { finished: false, asked: true }
}
