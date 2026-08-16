import { config } from './config.js';
import { createBot, installCommands, installMenuButton } from './bot.js';
import { startServer } from './server.js';

const server = await startServer();
const bot = createBot();

await installMenuButton(bot);
await installCommands(bot);

if (config.allowDevAuth) {
  console.warn('[warn] ALLOW_DEV_AUTH=1 — the API accepts unauthenticated requests. Do not run this in production.');
}

bot.start({
  onStart: (info) => console.log(`[bot] @${info.username} polling; Mini App at ${config.webappUrl}`),
});

const shutdown = async (signal) => {
  console.log(`\n[${signal}] shutting down`);
  await bot.stop();
  server.close(() => process.exit(0));
};

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
