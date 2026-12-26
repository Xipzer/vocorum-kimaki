import type { Bot } from './bot.ts'
import type { ChoiceInput, Claim } from './mirror-choice.ts'

type ClaimHere = (bot: Bot, input: ChoiceInput) => Claim | Promise<Claim>

export const kinds = new Map<string, ClaimHere>()

export function choiceKind(kind: string, claimHere: ClaimHere) {
  kinds.set(kind, claimHere)
}
