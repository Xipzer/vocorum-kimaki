import { ButtonStyle } from 'discord.js'

import { asSubtext, button, buttonRow, formatError, selectRow, textOnly, type ModelRef, type UiMessage } from './format-parts.ts'

export const RUN_RESUME_PREFIX = 'run-resume:'
export type Cause = 'network' | 'blocked' | 'login' | 'request' | 'account' | 'model'
const ACCOUNT_TEXT = /credit balance|insufficient[-_\s](?:quota|credits?|funds|balance)|quota[-_\s]exceeded|exceeded your (?:current )?quota|usage[-_\s]limit|spending[-_\s]limit|billing|payment required|out of credits?/i
const BILLING_TEXT = /credit balance|insufficient[-_\s](?:credits?|funds|balance)|billing|payment required|out of credits?/i
export function isBillingError(error: StructuredError): boolean {
  return error.status === 402 || BILLING_TEXT.test(error.message)
}

const ACCOUNT_TYPES = new Set(['provider.quota', 'provider.chatgpt-limit', 'provider.go-limit', 'provider.free-limit', 'provider.budget-limit', 'provider.model-budget-limit'])
const LOGIN_TEXT = /login failed|invalid_grant|refresh token|token endpoint returned 40[013]\b|oauth token (?:has )?(?:expired|been revoked)/i
const MODEL_TEXT = /model unavailable|model\b[^.]{0,60}(?:not found|does not exist|is not available|not supported|deprecated)|not_found_error/i
export type Waiting = Failure & { until: number }
export type Failure = { attempt: string; cause: Cause; text: string; message: string; model: string | null }
type StructuredError = { type: string; message: string; status?: number }

export function causeOf(error: StructuredError): { cause: Cause; resumable: boolean } {
  if (error.type === 'provider.content-filter') return { cause: 'blocked', resumable: true }
  if (error.type === 'provider.auth' || error.status === 401 || LOGIN_TEXT.test(error.message)) return { cause: 'login', resumable: true }
  if (ACCOUNT_TYPES.has(error.type) || error.status === 402 || error.status === 403 || ACCOUNT_TEXT.test(error.message)) return { cause: 'account', resumable: true }
  if (/prefill/i.test(error.message)) return { cause: 'request', resumable: true }
  if (MODEL_TEXT.test(error.message)) return { cause: 'model', resumable: true }
  if (error.type === 'compaction.failed') return { cause: 'network', resumable: true }
  if (error.type === 'provider.invalid-request' || (error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429)) {
    return { cause: 'request', resumable: false }
  }
  return { cause: 'network', resumable: true }
}

export const resumeKey = (attempt: string) => `${RUN_RESUME_PREFIX}${attempt}`

export function resumeModels({ models, first, blocked }: { models: Readonly<Record<string, { name: string }>>; first: readonly string[]; blocked: string | null }): Array<[string, { name: string }]> {
  const order = [...new Set([...first.filter((ref) => ref in models), ...Object.keys(models)])]
  return order.filter((ref) => ref !== blocked).slice(0, 25).map((ref) => [ref, models[ref]!])
}

export function failureMessage({ failure, models, first = [] }: { failure: Failure; models: Readonly<Record<string, { name: string }>>; first?: readonly string[] }): UiMessage {
  const id = (cause: Cause, extra = '') => `${RUN_RESUME_PREFIX}${failure.attempt}:${cause}${extra}`
  const { cause } = failure
  if (cause === 'blocked') {
    const others = resumeModels({ models, first, blocked: failure.model })
    const content = `${failure.text}\n${asSubtext('The provider blocked this reply, so the same model would be blocked again. Pick another model to resume on.')}`
    if (others.length === 0) return textOnly(content)
    return { content, components: [selectRow({ customId: id('blocked'), placeholder: 'Resume on another model', options: others.map(([ref, m]) => ({ label: m.name.slice(0, 100), value: ref })) })] }
  }
  if (cause === 'account' || cause === 'model') {
    const others = resumeModels({ models, first, blocked: failure.model })
    const why = cause === 'account'
      ? 'The account is out of credit or at its limit. Resume once it is topped up or has reset, or carry on with another model.'
      : 'This model is not available. Pick another model to carry on.'
    const select = others.length ? [selectRow({ customId: `${id(cause)}:pick`, placeholder: cause === 'account' ? 'Switch model' : 'Resume on another model', options: others.map(([ref, m]) => ({ label: m.name.slice(0, 100), value: ref })) })] : []
    const resume = cause === 'account' ? [buttonRow([button({ customId: id('account'), label: 'Resume', style: ButtonStyle.Success })])] : []
    if (resume.length + select.length === 0) return textOnly(`${failure.text}\n${asSubtext(why)}`)
    return { content: `${failure.text}\n${asSubtext(why)}`, components: [...resume, ...select] }
  }
  if (cause === 'login') {
    return { content: `${failure.text}\n${asSubtext('The login expired. Log in again, then resume.')}`, components: [buttonRow([button({ customId: id('login'), label: 'How to log in' }), button({ customId: id('network'), label: 'Resume', style: ButtonStyle.Success })])] }
  }
  if (cause === 'request' && !/prefill/i.test(failure.message)) return textOnly(failure.text)
  return { content: failure.text, components: [buttonRow([button({ customId: id(cause), label: 'Resume', style: ButtonStyle.Success })])] }
}

export function newWaiting({ error, at, until, attempt, model }: { error: StructuredError; at: number; until: number; attempt: number; model: ModelRef | null }): Waiting {
  const message = error.message.replace(/\s+/g, ' ').slice(0, 200)
  return {
    attempt: at.toString(36), cause: causeOf(error).cause, until, message: error.message, model: model ? `${model.providerID}/${model.id}` : null,
    text: asSubtext(`retrying <t:${Math.round(until / 1000)}:R>, <t:${Math.round(until / 1000)}:f> (attempt ${attempt}): ${message}`),
  }
}

export function waitingMessage({ waiting, models, first = [] }: { waiting: Waiting; models: Readonly<Record<string, { name: string }>>; first?: readonly string[] }): UiMessage {
  const id = (cause: string) => `${RUN_RESUME_PREFIX}${waiting.attempt}:${cause}`
  const login = waiting.cause === 'login'
  const buttons = buttonRow([...(login ? [button({ customId: id('login'), label: 'How to log in' })] : []), button({ customId: id('wait'), label: 'Retry now', style: ButtonStyle.Success })])
  const others = resumeModels({ models, first, blocked: waiting.model })
  const content = `${waiting.text}\n${asSubtext(login ? 'The login is not valid. Log in again, then retry now.' : 'It retries by itself at that time. Retry now, or carry on with another model.')}`
  return { content, components: [buttons, ...(others.length ? [selectRow({ customId: `${id('wait')}:pick`, placeholder: 'Switch model', options: others.map(([ref, m]) => ({ label: m.name.slice(0, 100), value: ref })) })] : [])] }
}

export function newFailure({ error, at, model }: { error: StructuredError; at: number; model: ModelRef | null }): Failure {
  return { attempt: at.toString(36), cause: causeOf(error).cause, text: formatError(error.message), message: error.message, model: model ? `${model.providerID}/${model.id}` : null }
}

export function settledMessage(failure: Failure, line: string): UiMessage {
  return textOnly(`${failure.text}\n${asSubtext(line)}`)
}

export function resumeNote(failure: Failure): string {
  return `The previous run stopped on an error (${failure.message.replace(/\s+/g, ' ').slice(0, 200)}). Nothing else happened since. Continue the task from where it stopped.`
}

export type ResumeMark = { attempt: string; by: string; model?: string }
export function readResumeMark(metadata: Readonly<Record<string, unknown>> | undefined): ResumeMark | null {
  const mark = metadata?.['kimakiResume']
  if (!mark || typeof mark !== 'object') return null
  const { attempt, by, model } = mark as Record<string, unknown>
  return typeof attempt === 'string' && typeof by === 'string' ? { attempt, by, ...(typeof model === 'string' && { model }) } : null
}
