import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';

const BOT_TOKEN = '123456:TEST-TOKEN-not-a-real-one';
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inboxbot-align-'));

process.env.BOT_TOKEN = BOT_TOKEN;
process.env.WEBAPP_URL = 'https://example.test';
process.env.DATABASE_PATH = path.join(dbDir, 'test.db');
process.env.ALLOW_DEV_AUTH = '0';
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;

const { createServer } = await import('../src/server.js');
const { sanitizeEvaluations } = await import('../src/alignment.js');

/** Deterministic stand-in for the Claude call: judges by keyword, counts calls. */
const evaluatorLog = [];
const fakeEvaluator = async (goals, notes) => {
  evaluatorLog.push(notes.map((note) => note.id));
  return notes.map((note) => ({
    id: note.id,
    verdict: note.text.includes('album') ? 'supports' : note.text.includes('crypto') ? 'conflicts' : 'neutral',
    goalId: note.text.includes('album') || note.text.includes('crypto') ? goals[0].id : null,
    reason: 'because test',
  }));
};

let base;
let server;
let noAlignmentServer;
let noAlignmentBase;

before(async () => {
  server = createServer({ evaluator: fakeEvaluator }).listen(0);
  noAlignmentServer = createServer({ evaluator: null }).listen(0);
  await Promise.all([
    new Promise((resolve) => server.once('listening', resolve)),
    new Promise((resolve) => noAlignmentServer.once('listening', resolve)),
  ]);
  base = `http://127.0.0.1:${server.address().port}`;
  noAlignmentBase = `http://127.0.0.1:${noAlignmentServer.address().port}`;
});

after(() => {
  server.close();
  noAlignmentServer.close();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function signInitData(userId) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: 'AAF_test',
    user: JSON.stringify({ id: userId, first_name: 'Isaac' }),
  });
  const checkString = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(checkString).digest('hex'));
  return params.toString();
}

function call(userId, origin = () => base) {
  const initData = signInitData(userId);
  return async (method, route, body) => {
    const response = await fetch(`${origin()}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `tma ${initData}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}

describe('goals', () => {
  const as = call(3001);

  test('CRUD round trip', async () => {
    assert.deepEqual((await as('GET', '/api/board')).body.goals, []);

    const { status, body: goal } = await as('POST', '/api/goals', { text: 'finish the album' });
    assert.equal(status, 201);
    assert.equal(goal.text, 'finish the album');

    const { body: board } = await as('GET', '/api/board');
    assert.equal(board.goals.length, 1);
    assert.equal(board.alignmentAvailable, true);

    assert.equal((await as('DELETE', `/api/goals/${goal.id}`)).status, 204);
    assert.deepEqual((await as('GET', '/api/board')).body.goals, []);
  });

  test('rejects empty goals and enforces the cap', async () => {
    assert.equal((await as('POST', '/api/goals', { text: '  ' })).status, 400);
    const ids = [];
    for (let i = 0; i < 10; i += 1) {
      const { body } = await as('POST', '/api/goals', { text: `goal ${i}` });
      ids.push(body.id);
    }
    assert.equal((await as('POST', '/api/goals', { text: 'one too many' })).status, 400);
    for (const id of ids) await as('DELETE', `/api/goals/${id}`);
  });

  test('users cannot touch each other\'s goals', async () => {
    const alice = call(3002);
    const mallory = call(3003);
    const { body: goal } = await alice('POST', '/api/goals', { text: 'private goal' });
    assert.equal((await mallory('DELETE', `/api/goals/${goal.id}`)).status, 404);
    assert.equal((await mallory('GET', '/api/board')).body.goals.length, 0);
    await alice('DELETE', `/api/goals/${goal.id}`);
  });
});

describe('alignment check', () => {
  const as = call(3010);

  test('requires goals, then evaluates and stores verdicts', async () => {
    await as('POST', '/api/notes', { text: 'mix the album single' });
    await as('POST', '/api/notes', { text: 'day-trade crypto on the side' });
    await as('POST', '/api/notes', { text: 'buy oat milk' });

    assert.equal((await as('POST', '/api/alignment/check')).status, 400); // no goals yet

    await as('POST', '/api/goals', { text: 'finish the album by December' });
    const { status, body } = await as('POST', '/api/alignment/check');
    assert.equal(status, 200);
    assert.equal(body.evaluated, 3);
    assert.equal(body.remaining, 0);

    const verdicts = Object.fromEntries(body.notes.map((n) => [n.text, n.alignment?.verdict]));
    assert.equal(verdicts['mix the album single'], 'supports');
    assert.equal(verdicts['day-trade crypto on the side'], 'conflicts');
    assert.equal(verdicts['buy oat milk'], 'neutral');
    assert.equal(
      body.notes.find((n) => n.text === 'mix the album single').alignment.reason,
      'because test',
    );
  });

  test('verdicts are cached — a second check evaluates nothing', async () => {
    const callsBefore = evaluatorLog.length;
    const { body } = await as('POST', '/api/alignment/check');
    assert.equal(body.evaluated, 0);
    assert.equal(evaluatorLog.length, callsBefore, 'evaluator must not be called again');
  });

  test('editing a note invalidates only that note', async () => {
    const { body: board } = await as('GET', '/api/board');
    const note = board.notes.find((n) => n.text === 'buy oat milk');
    await as('PATCH', `/api/notes/${note.id}`, { text: 'buy oat milk and bread' });

    // The stale verdict must not be served in the meantime.
    const { body: mid } = await as('GET', '/api/board');
    assert.equal(mid.notes.find((n) => n.id === note.id).alignment, null);

    const { body: checked } = await as('POST', '/api/alignment/check');
    assert.equal(checked.evaluated, 1);
    assert.deepEqual(evaluatorLog.at(-1), [note.id]);
  });

  test('changing the goal set invalidates every verdict', async () => {
    await as('POST', '/api/goals', { text: 'run a 10k in spring' });
    const { body: board } = await as('GET', '/api/board');
    assert.ok(board.notes.every((n) => n.alignment === null), 'all verdicts must go stale');

    const { body: checked } = await as('POST', '/api/alignment/check');
    assert.equal(checked.evaluated, 3);
  });

  test('returns 503 when no evaluator is configured', async () => {
    const unconfigured = call(3010, () => noAlignmentBase);
    const { status, body } = await unconfigured('POST', '/api/alignment/check');
    assert.equal(status, 503);
    assert.match(body.error, /not configured/);

    const { body: board } = await unconfigured('GET', '/api/board');
    assert.equal(board.alignmentAvailable, false);
  });
});

describe('sanitizeEvaluations', () => {
  const notes = [{ id: 1, text: 'a' }, { id: 2, text: 'b' }];
  const goals = [{ id: 10, text: 'g' }];

  test('drops unknown ids, bad verdicts, foreign goal ids and duplicates', () => {
    const clean = sanitizeEvaluations(
      [
        { id: 1, verdict: 'supports', goalId: 10, reason: 'ok' },
        { id: 1, verdict: 'conflicts', goalId: 10, reason: 'duplicate' },
        { id: 2, verdict: 'excellent', goalId: 10, reason: 'bad verdict' },
        { id: 99, verdict: 'neutral', goalId: null, reason: 'unknown note' },
      ],
      notes,
      goals,
    );
    assert.deepEqual(clean, [{ id: 1, verdict: 'supports', goalId: 10, reason: 'ok' }]);
  });

  test('nulls a goalId that does not belong to the user', () => {
    const clean = sanitizeEvaluations(
      [{ id: 2, verdict: 'supports', goalId: 777, reason: 'x' }],
      notes,
      goals,
    );
    assert.equal(clean[0].goalId, null);
  });
});
