import 'dotenv/config';

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}. Copy .env.example to .env and fill it in.`);
  }
  return value;
}

export const config = {
  botToken: required('BOT_TOKEN'),
  webappUrl: required('WEBAPP_URL').replace(/\/+$/, ''),
  port: Number(process.env.PORT || 3000),
  databasePath: process.env.DATABASE_PATH || './data/inboxbot.db',
  allowDevAuth: process.env.ALLOW_DEV_AUTH === '1',
  devUserId: Number(process.env.DEV_USER_ID || 1),
  // initData older than this is rejected, so a leaked URL stops working quickly.
  initDataMaxAgeSeconds: 24 * 60 * 60,
};

// The board layout. Order here is the order of columns in the Mini App.
// `id` is what gets stored on each note, so renaming a title is free but
// changing an id needs a migration.
export const COLUMNS = [
  { id: 'inbox', title: 'Inbox', hint: 'Everything lands here' },
  { id: 'next', title: 'Next', hint: 'Doing this soon' },
  { id: 'later', title: 'Later', hint: 'Worth keeping, not now' },
  { id: 'done', title: 'Done', hint: 'Finished or discarded' },
];

export const COLUMN_IDS = new Set(COLUMNS.map((c) => c.id));
export const DEFAULT_COLUMN = 'inbox';
