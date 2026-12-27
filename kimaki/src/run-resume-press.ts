import { MessageFlags, type ButtonInteraction, type StringSelectMenuInteraction } from 'discord.js'

import { oc, type Bot } from './bot.ts'
import { ConfigError } from './errors.ts'
import { asSubtext } from './format-parts.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { freeReceipt, holdReceipt, keepReceipt } from './mirror-choice.ts'
import { interrupt } from './prompt.ts'
import { RUN_RESUME_PREFIX, resumeNote, settledMessage, type Failure, type ResumeMark } from './run-resume.ts'

const logger = createLogger('RESUME')

const LOGIN_STEPS = 'Log in again: run `/login` in this server, or `kimaki login <provider>` in a terminal on the machine that runs this session. The run goes on by itself once the login works.'

const NO_RUN = new Set(['idle', 'agent-switched', 'model-switched', 'location-switched', 'system'])

async function fromLine(bot: Bot, { sessionId, attempt, cause, content }: { sessionId: string; attempt: string; cause: string; content: string }): Promise<Failure | 'newer' | Error> {
  const [active, messages] = await Promise.all([
    oc(bot, 'session.active', (client) => client.session.active()),
    oc(bot, 'message.list', (client) => client.message.list({ sessionID: sessionId, order: 'desc', limit: 10 })),
  ])
  if (active instanceof Error) return active
  if (messages instanceof Error) return messages
  const since = messages.data.some((message) => !NO_RUN.has(message.type) && message.time.created > parseInt(attempt, 36))
  if (since || sessionId in active !== (cause === 'wait')) return 'newer'
  const text = content.split('\n')[0]!
  return { attempt, cause: 'network', text, message: text.replace(/^-# ✗ /, ''), model: null }
}

export const resumeChoice = (sessionId: string, attempt: string) => ({ kind: 'resume', id: JSON.stringify([sessionId, attempt]), sessionId, label: 'Resumed' })

async function press(bot: Bot, interaction: ButtonInteraction | StringSelectMenuInteraction) {
  const [attempt = '', cause = '', ...rest] = interaction.customId.slice(RUN_RESUME_PREFIX.length).split(':')
  const sessionId = bot.store.getState().roots[interaction.channelId]
  if (!sessionId) return
  if (cause === 'login') {
    return interaction.reply({ content: LOGIN_STEPS, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  await interaction.deferUpdate().catch(() => undefined)
  const choice = resumeChoice(sessionId, attempt)
  const { chosen, done } = holdReceipt(bot, choice)
  if (done) return interaction.editReply({ content: `${interaction.message.content}\n${asSubtext('A newer run started')}`, components: [] }).catch(() => undefined)
  if (!chosen) return
  const resumed = await resume(bot, interaction, { sessionId, attempt, cause, model: interaction.isStringSelectMenu() ? interaction.values[0] : rest.length ? rest.join(':') : undefined }).catch((error: Error) => error)
  if (resumed === true) keepReceipt(bot, choice)
  else freeReceipt(bot, choice)
  if (resumed instanceof Error) throw resumed
}

async function resume(bot: Bot, interaction: ButtonInteraction | StringSelectMenuInteraction, { sessionId, attempt, cause, model }: { sessionId: string; attempt: string; cause: string; model?: string }) {
  const view = bot.store.getState().threads[interaction.channelId]
  const known = [view?.waiting, view?.failure].find((one) => one?.attempt === attempt)
  const failure = known ?? (await fromLine(bot, { sessionId, attempt, cause, content: interaction.message.content }))
  if (failure instanceof Error) {
    logger.warn(`resume of ${sessionId}`, failure)
    return interaction.followUp({ content: `Could not resume: ${failure.message}. Press again in a moment.`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  const waiting = known ? known === view?.waiting : cause === 'wait'
  if (failure === 'newer' || (view?.turn && !waiting)) {
    return interaction.editReply({ content: `${interaction.message.content}\n${asSubtext('A newer run started')}`, components: [] }).catch(() => undefined)
  }
  const by = interaction.member && 'displayName' in interaction.member ? interaction.member.displayName : interaction.user.username
  const went = await carryOn(bot, { sessionId, failure, waiting, by, model })
  if (went instanceof Error) {
    logger.warn(`resume of ${sessionId}${model ? ` on ${model}` : ''}`, went)
    return interaction.followUp({ content: went.message, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  if (!known) await interaction.editReply(settledMessage(failure, `Resumed${model ? ` on ${model}` : ''} by ${by}`)).catch(() => undefined)
  return true
}

export async function carryOn(bot: Bot, { sessionId, failure, waiting, by, model }: { sessionId: string; failure: Failure; waiting: boolean; by: string; model?: string }): Promise<Error | void> {
  if (waiting) {
    const stopped = await interrupt(bot, sessionId)
    if (stopped instanceof Error) return new ConfigError({ reason: `Could not stop the waiting run: ${stopped.message}`, cause: stopped })
  }
  if (model) {
    const [providerID, ...idParts] = model.split('/')
    const switched = await oc(bot, 'session.switchModel', (client) => client.session.switchModel({ sessionID: sessionId, model: { providerID: providerID!, id: idParts.join('/') } }))
    if (switched instanceof Error) return new ConfigError({ reason: `Could not switch to ${model}: ${switched.message}`, cause: switched })
  }
  const mark: ResumeMark = { attempt: failure.attempt, by, ...(model && { model }) }
  const sent = await oc(bot, 'session.synthetic', (client) => client.session.synthetic({ sessionID: sessionId, text: resumeNote(failure), description: 'Resume after a failed run', metadata: { kimakiResume: mark, ...(bot.home && { home: bot.home }) }, delivery: 'steer', resume: true }))
  if (sent instanceof Error) return new ConfigError({ reason: `Could not resume: ${sent.message}`, cause: sent })
  logger.log(`session ${sessionId} resumed by ${by} after ${failure.cause} failure${model ? ` on ${model}` : ''}`)
}

export const runResumeRoutes: InteractionRoutes = {
  buttons: { [RUN_RESUME_PREFIX]: press },
  selects: { [RUN_RESUME_PREFIX]: press },
}
