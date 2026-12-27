import { ComponentType, MessageFlags, type ButtonInteraction, type ModalSubmitInteraction, type StringSelectMenuInteraction } from 'discord.js'

type Pressed = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction

export async function pressedLate(interaction: Pressed, said: string, { drop }: { drop?: string } = {}): Promise<unknown> {
  const message = interaction.isModalSubmit() && !interaction.isFromMessage() ? null : interaction.message
  if (!message) return interaction.reply({ content: said, flags: MessageFlags.Ephemeral })
  const line = `-# ${said}`
  const once = message.content.endsWith(line) ? message.content.slice(0, -line.length) : message.content
  const before = (drop ? once.replace(drop, '') : once).trimEnd()
  const body = message.flags.has(MessageFlags.IsComponentsV2)
    ? { components: [...message.components.filter((c) => c.type !== ComponentType.ActionRow).map((c) => c.toJSON()), { type: ComponentType.TextDisplay as const, content: line }] }
    : { content: before ? `${before.slice(0, 2000 - line.length - 2)}\n\n${line}` : line, components: [] }
  const change = { ...body, allowedMentions: { parse: [] } }
  if (interaction.deferred || interaction.replied) return interaction.editReply(change)
  return (interaction as ButtonInteraction).update(change)
}
