import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { COLUMNS, COLUMN_IDS, config } from './config.js';
import { requireTelegramAuth } from './auth.js';
import {
  countsByColumn,
  createNote,
  deleteNote,
  listNotes,
  moveNote,
  updateNoteText,
} from './db.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_TEXT_LENGTH = 4096;

export function createServer() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  // Telegram loads the Mini App in an iframe/webview on web.telegram.org.
  app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', "frame-ancestors https://web.telegram.org https://*.telegram.org");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/health', (req, res) => res.json({ ok: true }));

  const api = express.Router();
  api.use(requireTelegramAuth);

  api.get('/board', (req, res) => {
    res.json({
      columns: COLUMNS,
      notes: listNotes(req.user.id),
      counts: countsByColumn(req.user.id),
      user: { firstName: req.user.firstName },
    });
  });

  api.post('/notes', (req, res) => {
    const text = normalizeText(req.body?.text);
    if (!text) return res.status(400).json({ error: 'text is required' });
    const column = req.body?.column;
    if (column !== undefined && !COLUMN_IDS.has(column)) {
      return res.status(400).json({ error: 'unknown column' });
    }
    res.status(201).json(createNote(req.user.id, text, { source: 'miniapp', columnId: column }));
  });

  api.patch('/notes/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });

    const { text, column, index } = req.body ?? {};
    let note = null;

    if (text !== undefined) {
      const clean = normalizeText(text);
      if (!clean) return res.status(400).json({ error: 'text cannot be empty' });
      note = updateNoteText(req.user.id, id, clean);
      if (!note) return res.status(404).json({ error: 'not found' });
    }

    if (column !== undefined) {
      if (!COLUMN_IDS.has(column)) return res.status(400).json({ error: 'unknown column' });
      const target = Number.isInteger(index) ? index : 0;
      note = moveNote(req.user.id, id, column, target);
      if (!note) return res.status(404).json({ error: 'not found' });
    }

    if (!note) return res.status(400).json({ error: 'nothing to update' });
    res.json(note);
  });

  api.delete('/notes/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
    if (!deleteNote(req.user.id, id)) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  app.use('/api', api);
  app.use(express.static(publicDir, { extensions: ['html'] }));

  app.use((error, req, res, next) => {
    console.error('[server]', error);
    if (res.headersSent) return next(error);
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}

function normalizeText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_TEXT_LENGTH);
}

export function startServer() {
  return new Promise((resolve) => {
    const server = createServer().listen(config.port, () => {
      console.log(`[server] listening on http://localhost:${config.port}`);
      resolve(server);
    });
  });
}
