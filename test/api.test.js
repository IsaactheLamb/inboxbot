import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';

const BOT_TOKEN = '123456:TEST-TOKEN-not-a-real-one';
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inboxbot-test-'));

process.env.BOT_TOKEN = BOT_TOKEN;
process.env.WEBAPP_URL = 'https://example.test';
process.env.DATABASE_PATH = path.join(dbDir, 'test.db');
process.env.ALLOW_DEV_AUTH = '0';

const { createServer } = await import('../src/server.js');

let base;
let server;

before(async () => {
  server = createServer().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

/** Build a correctly signed initData string, the way Telegram would. */
function signInitData({ userId = 42, authDate = Math.floor(Date.now() / 1000), extra = {} } = {}) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: 'AAF_test',
    user: JSON.stringify({ id: userId, first_name: 'Isaac' }),
    ...extra,
  });
  const checkString = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(checkString).digest('hex'));
  return params.toString();
}

function call(initData) {
  return async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(initData === null ? {} : { Authorization: `tma ${initData}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}

describe('initData auth', () => {
  test('rejects a request with no Authorization header', async () => {
    const { status } = await call(null)('GET', '/api/board');
    assert.equal(status, 401);
  });

  test('rejects a tampered payload', async () => {
    const initData = signInitData();
    const tampered = initData.replace(/user=[^&]*/, `user=${encodeURIComponent(JSON.stringify({ id: 99, first_name: 'Mallory' }))}`);
    const { status, body } = await call(tampered)('GET', '/api/board');
    assert.equal(status, 401);
    assert.equal(body.error, 'initData signature mismatch');
  });

  test('rejects initData that is too old', async () => {
    const stale = signInitData({ authDate: Math.floor(Date.now() / 1000) - 60 * 60 * 25 });
    const { status, body } = await call(stale)('GET', '/api/board');
    assert.equal(status, 401);
    assert.equal(body.error, 'initData expired');
  });

  test('accepts a signed payload that carries a signature field', async () => {
    // `signature` belongs in the data-check-string for the bot-token flow; only
    // the Ed25519 third-party flow strips it out.
    const initData = signInitData({ extra: { signature: 'abc123' } });
    const { status } = await call(initData)('GET', '/api/board');
    assert.equal(status, 200);
  });
});

describe('board', () => {
  const as = call(signInitData({ userId: 1001 }));

  test('starts empty with the configured columns', async () => {
    const { status, body } = await as('GET', '/api/board');
    assert.equal(status, 200);
    assert.deepEqual(body.columns.map((c) => c.id), ['inbox', 'next', 'later', 'done']);
    assert.deepEqual(body.notes, []);
  });

  test('captures land at the top of the inbox, newest first', async () => {
    for (const text of ['first', 'second', 'third']) {
      const { status } = await as('POST', '/api/notes', { text });
      assert.equal(status, 201);
    }
    const { body } = await as('GET', '/api/board');
    const inbox = body.notes.filter((n) => n.column === 'inbox').sort((a, b) => a.position - b.position);
    assert.deepEqual(inbox.map((n) => n.text), ['third', 'second', 'first']);
  });

  test('rejects an empty note and an unknown column', async () => {
    assert.equal((await as('POST', '/api/notes', { text: '   ' })).status, 400);
    assert.equal((await as('POST', '/api/notes', { text: 'x', column: 'nope' })).status, 400);
  });

  test('moves a note to another column at the requested index', async () => {
    const { body: before } = await as('GET', '/api/board');
    const inbox = before.notes.filter((n) => n.column === 'inbox').sort((a, b) => a.position - b.position);

    await as('PATCH', `/api/notes/${inbox[0].id}`, { column: 'next', index: 0 });
    await as('PATCH', `/api/notes/${inbox[1].id}`, { column: 'next', index: 0 });
    await as('PATCH', `/api/notes/${inbox[2].id}`, { column: 'next', index: 1 });

    const { body: after } = await as('GET', '/api/board');
    const next = after.notes.filter((n) => n.column === 'next').sort((a, b) => a.position - b.position);
    assert.deepEqual(next.map((n) => n.text), ['second', 'first', 'third']);
    assert.equal(after.counts.next, 3);
    assert.equal(after.counts.inbox, undefined);
  });

  test('reorders within a column', async () => {
    const { body: before } = await as('GET', '/api/board');
    const next = before.notes.filter((n) => n.column === 'next').sort((a, b) => a.position - b.position);
    // Send the top card to the bottom.
    await as('PATCH', `/api/notes/${next[0].id}`, { column: 'next', index: 2 });

    const { body: after } = await as('GET', '/api/board');
    const reordered = after.notes.filter((n) => n.column === 'next').sort((a, b) => a.position - b.position);
    assert.deepEqual(reordered.map((n) => n.text), ['first', 'third', 'second']);
  });

  test('survives repeated moves into the same gap', async () => {
    // Each move halves the gap; this is well past float precision if positions
    // were never renormalized.
    const { body } = await as('GET', '/api/board');
    const target = body.notes.find((n) => n.text === 'third');
    for (let i = 0; i < 200; i += 1) {
      const { status } = await as('PATCH', `/api/notes/${target.id}`, { column: 'next', index: 1 });
      assert.equal(status, 200);
    }
    const { body: after } = await as('GET', '/api/board');
    const next = after.notes.filter((n) => n.column === 'next').sort((a, b) => a.position - b.position);
    assert.deepEqual(next.map((n) => n.text), ['first', 'third', 'second']);
    assert.equal(new Set(next.map((n) => n.position)).size, 3, 'positions must stay distinct');
  });

  test('edits and deletes a note', async () => {
    const { body: created } = await as('POST', '/api/notes', { text: 'typo heer' });
    const { body: edited } = await as('PATCH', `/api/notes/${created.id}`, { text: 'typo here' });
    assert.equal(edited.text, 'typo here');

    assert.equal((await as('DELETE', `/api/notes/${created.id}`)).status, 204);
    assert.equal((await as('DELETE', `/api/notes/${created.id}`)).status, 404);
  });
});

describe('isolation between users', () => {
  test('one user cannot read or move another user\'s notes', async () => {
    const alice = call(signInitData({ userId: 2001 }));
    const mallory = call(signInitData({ userId: 2002 }));

    const { body: note } = await alice('POST', '/api/notes', { text: 'alice private' });

    const { body: board } = await mallory('GET', '/api/board');
    assert.equal(board.notes.length, 0);

    assert.equal((await mallory('PATCH', `/api/notes/${note.id}`, { column: 'done', index: 0 })).status, 404);
    assert.equal((await mallory('DELETE', `/api/notes/${note.id}`)).status, 404);

    const { body: aliceBoard } = await alice('GET', '/api/board');
    assert.equal(aliceBoard.notes[0].column, 'inbox');
  });
});
