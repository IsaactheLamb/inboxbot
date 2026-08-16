import { Bot, InlineKeyboard } from 'grammy';
import { COLUMNS, config } from './config.js';
import { countsByColumn, createNote, listNotes } from './db.js';

const openBoard = () => new InlineKeyboard().webApp('Open board', config.webappUrl);

export function createBot() {
  const bot = new Bot(config.botToken);

  bot.command('start', async (ctx) => {
    await ctx.reply(
      [
        'This chat is your inbox.',
        '',
        'Send me anything — a half-thought, a link, a task, a name you want to remember. ' +
          'It lands in the Inbox column. When you have a minute, open the board and drag things ' +
          'into Next, Later or Done.',
        '',
        'Commands: /board to open it, /recent to see the last few captures.',
      ].join('\n'),
      { reply_markup: openBoard() },
    );
  });

  bot.command(['board', 'open'], async (ctx) => {
    const counts = countsByColumn(ctx.from.id);
    const summary = COLUMNS.map((column) => `${column.title} ${counts[column.id] ?? 0}`).join('  ·  ');
    await ctx.reply(summary, { reply_markup: openBoard() });
  });

  bot.command('recent', async (ctx) => {
    const notes = listNotes(ctx.from.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 10);
    if (notes.length === 0) {
      return ctx.reply('Nothing captured yet. Send me a thought.', { reply_markup: openBoard() });
    }
    const titles = COLUMNS.reduce((acc, column) => ({ ...acc, [column.id]: column.title }), {});
    const lines = notes.map((note) => `[${titles[note.column] ?? note.column}] ${firstLine(note.text)}`);
    await ctx.reply(lines.join('\n'), { reply_markup: openBoard() });
  });

  // Anything else that carries text becomes a note. Forwarded messages work
  // too, which is the fastest way to file something from another chat.
  bot.on('message', async (ctx) => {
    const text = ctx.message.text ?? ctx.message.caption;
    if (!text?.trim()) {
      return ctx.reply("I can only file text for now — send a note or a caption with the attachment.");
    }
    createNote(ctx.from.id, text.trim(), { messageId: ctx.message.message_id });
    const inboxCount = countsByColumn(ctx.from.id).inbox ?? 0;
    await ctx.reply(`Filed. Inbox: ${inboxCount}`, { reply_markup: openBoard() });
  });

  bot.catch((error) => console.error('[bot]', error));
  return bot;
}

/**
 * Register the ☰ menu button so the board is one tap away in every chat with
 * the bot, without needing a command first.
 */
export async function installMenuButton(bot) {
  await bot.api.setChatMenuButton({
    menu_button: { type: 'web_app', text: 'Board', web_app: { url: config.webappUrl } },
  });
}

export async function installCommands(bot) {
  await bot.api.setMyCommands([
    { command: 'board', description: 'Open the kanban board' },
    { command: 'recent', description: 'Show recent captures' },
    { command: 'start', description: 'How this works' },
  ]);
}

function firstLine(text) {
  const line = text.split('\n')[0];
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
