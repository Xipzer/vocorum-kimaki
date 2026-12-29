import { oc, type Bot } from './bot.ts'

export type Finished = { finished: boolean;  asked: boolean }

export async function loginFinished(bot: Bot, credentialID: string, { now = false }: { now?: boolean } = {}): Promise<Finished> {
  const round = await oc(bot, 'logins keepalive', (client) => client.rpc.call({ rpcID: 'kimaki-logins', method: 'keepalive', location: { directory: bot.dataDir }, input: now ? { login: credentialID } : { look: credentialID } }))
  if (round instanceof Error) return { finished: false, asked: false }
  const logins: unknown = round.output?.logins
  return { finished: Array.isArray(logins) && logins.some((login) => login?.id === credentialID && login.state === 'dead'), asked: round.output?.ran === true }
}
