import { ComponentType, DiscordAPIError, MessageFlags, RESTJSONErrorCodes, Routes, type ButtonInteraction, type Message, type ModalSubmitInteraction, type StringSelectMenuInteraction } from 'discord.js'
import type { Bot } from './bot.ts'

type Pressed = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction

export const wasTaken = (answer: Promise<unknown>): Promise<boolean> =>
  answer.then(() => true, (error: unknown) => !(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownInteraction))

export async function tooLate(bot: Pick<Bot, 'hubGateway'>, interaction: ModalSubmitInteraction, said: string, words: string): Promise<void> {
  const text = `${said}${words && `\n${words}`}`, parts = text.match(/[^]{1,1900}/gu) ?? [said]
  await interaction.client.rest.post(Routes.interactionCallback(interaction.id, interaction.token), {
    body: { type: 4, data: { content: parts[0], flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] }, ...(bot.hubGateway && { outcome: 'gone' }) } }, auth: false,
  })
  interaction.replied = true
  for (const content of parts.slice(1)) await interaction.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })
  if (interaction.isFromMessage() && interaction.message.components.length) await interaction.message.edit(closed(interaction.message, said)).catch(() => undefined)
}

export async function pressedLate(interaction: Pressed, said: string, { drop }: { drop?: string } = {}): Promise<unknown> {
  const message = interaction.isModalSubmit() && !interaction.isFromMessage() ? null : interaction.message
  if (!message) return interaction.reply({ content: said, flags: MessageFlags.Ephemeral })
  const change = closed(message, said, drop)
  if (interaction.deferred || interaction.replied) return interaction.editReply(change)
  return (interaction as ButtonInteraction).update(change)
}

function closed(message: Message, said: string, drop?: string) {
  const line = `-# ${said}`
  const once = message.content.endsWith(line) ? message.content.slice(0, -line.length) : message.content
  const before = (drop ? once.replace(drop, '') : once).trimEnd()
  const body = message.flags.has(MessageFlags.IsComponentsV2)
    ? { components: [...message.components.filter((c) => c.type !== ComponentType.ActionRow).map((c) => c.toJSON()), { type: ComponentType.TextDisplay as const, content: line }] }
    : { content: before ? `${before.slice(0, 2000 - line.length - 2)}\n\n${line}` : line, components: [] }
  return { ...body, allowedMentions: { parse: [] } }
}
