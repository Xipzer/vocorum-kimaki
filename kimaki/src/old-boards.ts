import { MessageFlags } from 'discord.js'

import type { InteractionRoutes } from './interaction-context.ts'

export const oldBoardRoutes: InteractionRoutes = {
  buttons: {
    'board:': async (bot, interaction) => {
      if (!bot.store.getState().roots[interaction.channelId]) return
      await interaction.reply({ content: 'This Board is closed. Write your answer in the thread.', flags: MessageFlags.Ephemeral }).catch(() => undefined)
    },
  },
}
