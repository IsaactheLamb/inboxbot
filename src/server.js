import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { COLUMNS, COLUMN_IDS, config } from './config.js';
import { requireTelegramAuth } from './auth.js';
import {
  countsByColumn,
  createGoal,
  createNote,
  deleteGoal,
  deleteNote,
  listGoals,
  listNotes,
  moveNote,
  notesNeedingAlignment,
  saveAlignments,
  updateNoteText,
} from './db.js';
import { createAlignmentEvaluator, MAX_BATCH, sanitizeEvaluations } from './alignment.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_TEXT_LENGTH = 4096;
const MAX_GOAL_LENGTH = 300;
const MAX_GOALS = 10;

export function createServer({ evaluator = createAlignmentEvaluator() } = {}) {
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
      goals: listGoals(req.user.id),
      alignmentAvailable: Boolean(evaluator),
      user: { firstName: req.user.firstName },
    });
  });

  api.post('/goals', (req, res) => {
    const text = normalizeText(req.body?.text, MAX_GOAL_LENGTH);
    if (!text) return res.status(400).json({ error: 'text is required' });
    if (listGoals(req.user.id).length >= MAX_GOALS) {
      return res.status(400).json({ error: `keep it to ${MAX_GOALS} goals — fewer, sharper goals judge better` });
    }
    res.status(201).json(createGoal(req.user.id, text));
  });

  api.delete('/goals/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
    if (!deleteGoal(req.user.id, id)) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  api.post('/alignment/check', async (req, res, next) => {
    try {
      if (!evaluator) {
        return res.status(503).json({
          error: 'alignment is not configured — set ANTHROPIC_API_KEY on the server',
        });
      }
      const goals = listGoals(req.user.id);
      if (goals.length === 0) {
        return res.status(400).json({ error: 'add at least one goal first' });
      }

      const stale = notesNeedingAlignment(req.user.id);
      if (stale.length === 0) {
        return res.json({ evaluated: 0, remaining: 0, notes: listNotes(req.user.id) });
      }

      const batch = stale.slice(0, MAX_BATCH);
      let evaluations;
      try {
        evaluations = sanitizeEvaluations(await evaluator(goals, batch), batch, goals);
      } catch (error) {
        console.error('[alignment]', error);
        return res.status(502).json({ error: `alignment check failed: ${error.message}` });
      }
      saveAlignments(req.user.id, evaluations);

      res.json({
        evaluated: evaluations.length,
        remaining: stale.length - batch.length,
        notes: listNotes(req.user.id),
      });
    } catch (error) {
      next(error);
    }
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

function normalizeText(value, maxLength = MAX_TEXT_LENGTH) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

export function startServer() {
  return new Promise((resolve) => {
    const server = createServer().listen(config.port, () => {
      console.log(`[server] listening on http://localhost:${config.port}`);
      resolve(server);
    });
  });
}
