const tg = window.Telegram?.WebApp;

const state = {
  columns: [],
  /** id -> note */
  notes: new Map(),
  /** columnId -> ordered array of note ids. This, not the server's `position`,
   *  is what the board renders from, so a drag never has to wait on a round
   *  trip to look right. */
  order: new Map(),
  goals: [],
  alignmentAvailable: false,
  filter: '',
  openNoteId: null,
};

const el = {
  board: document.getElementById('board'),
  search: document.getElementById('search'),
  live: document.getElementById('live'),
  capture: document.getElementById('capture'),
  captureInput: document.getElementById('capture-input'),
  sheet: document.getElementById('sheet'),
  sheetText: document.getElementById('sheet-text'),
  sheetMeta: document.getElementById('sheet-meta'),
  sheetAlignment: document.getElementById('sheet-alignment'),
  sheetMoves: document.getElementById('sheet-moves'),
  sheetSave: document.getElementById('sheet-save'),
  sheetDelete: document.getElementById('sheet-delete'),
  goalsOpen: document.getElementById('goals-open'),
  goalsSheet: document.getElementById('goals-sheet'),
  goalsList: document.getElementById('goals-list'),
  goalForm: document.getElementById('goal-form'),
  goalInput: document.getElementById('goal-input'),
  alignmentCheck: document.getElementById('alignment-check'),
  toast: document.getElementById('toast'),
};

const VERDICT_LABELS = {
  supports: 'Supports a goal',
  neutral: 'Neutral',
  conflicts: 'Pulls away from a goal',
};

const GRIP_ICON = `<svg viewBox="0 0 14 14" aria-hidden="true" focusable="false">
  <g fill="currentColor"><circle cx="5" cy="3" r="1.35"/><circle cx="9" cy="3" r="1.35"/>
  <circle cx="5" cy="7" r="1.35"/><circle cx="9" cy="7" r="1.35"/>
  <circle cx="5" cy="11" r="1.35"/><circle cx="9" cy="11" r="1.35"/></g></svg>`;

/* ------------------------------------------------------------------ api */

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      // Telegram signs this blob; the server verifies it with the bot token.
      Authorization: `tma ${tg?.initData ?? ''}`,
      ...options.headers,
    },
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(detail.error || `request failed (${response.status})`);
  }
  return response.status === 204 ? null : response.json();
}

/* ---------------------------------------------------------------- state */

function loadBoard(payload) {
  state.columns = payload.columns;
  state.goals = payload.goals ?? [];
  state.alignmentAvailable = Boolean(payload.alignmentAvailable);
  state.notes = new Map(payload.notes.map((note) => [note.id, note]));
  state.order = new Map(state.columns.map((column) => [column.id, []]));
  for (const note of [...payload.notes].sort((a, b) => a.position - b.position)) {
    // Notes in a column that no longer exists fall back to the first column.
    const bucket = state.order.get(note.column) ?? state.order.get(state.columns[0].id);
    bucket.push(note.id);
  }
}

const matchesFilter = (note) => !state.filter || note.text.toLowerCase().includes(state.filter);
const columnTitle = (id) => state.columns.find((column) => column.id === id)?.title ?? id;

/* --------------------------------------------------------------- render */

/** Skeleton cards on first paint, so the board never shows as an empty frame. */
function renderSkeleton() {
  el.board.replaceChildren(
    ...Array.from({ length: 4 }, (_, columnIndex) => {
      const column = document.createElement('section');
      column.className = 'column';
      column.setAttribute('aria-hidden', 'true');
      const title = document.createElement('div');
      title.className = 'skeleton skeleton--title';
      const list = document.createElement('div');
      list.className = 'column__list';
      const cards = [3, 2, 2, 1][columnIndex] ?? 2;
      for (let i = 0; i < cards; i += 1) {
        const card = document.createElement('div');
        card.className = 'skeleton skeleton--card';
        card.style.animationDelay = `${(columnIndex * 2 + i) * 70}ms`;
        list.append(card);
      }
      column.append(title, list);
      return column;
    }),
  );
}

function render({ stagger = false } = {}) {
  const scrollLeft = el.board.scrollLeft;
  el.board.replaceChildren(...state.columns.map((column) => renderColumn(column, stagger)));
  el.board.scrollLeft = scrollLeft;
}

function renderColumn(column, stagger) {
  const ids = state.order.get(column.id) ?? [];
  const notes = ids.map((id) => state.notes.get(id)).filter(Boolean);
  const visible = notes.filter(matchesFilter);

  const node = document.createElement('section');
  node.className = 'column';
  node.dataset.column = column.id;

  const head = document.createElement('div');
  head.className = 'column__head';
  const title = document.createElement('h2');
  title.className = 'column__title';
  title.textContent = column.title;
  const count = document.createElement('span');
  count.className = 'column__count';
  count.textContent = state.filter ? `${visible.length}/${notes.length}` : String(notes.length);
  count.setAttribute('aria-label', `${notes.length} notes`);
  head.append(title, count);

  const list = document.createElement('div');
  list.className = 'column__list';
  if (visible.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'column__empty';
    empty.textContent = state.filter ? 'No matches' : column.hint;
    list.append(empty);
  } else {
    list.append(...visible.map((note, index) => renderCard(note, stagger ? index : null)));
  }

  node.append(head, list);
  return node;
}

function renderCard(note, staggerIndex) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.id = String(note.id);
  card.tabIndex = 0;
  if (staggerIndex !== null) {
    card.classList.add('card--enter');
    card.style.setProperty('--i', String(Math.min(staggerIndex, 8)));
  }

  const grip = document.createElement('button');
  grip.className = 'card__grip';
  grip.type = 'button';
  grip.innerHTML = GRIP_ICON;
  // Drag is pointer-only, so the grip doubles as the keyboard control.
  grip.setAttribute('aria-label', `Move note. In ${columnTitle(note.column)}. Use arrow keys to move.`);
  // Index computed from the DOM would not match the real list while a filter
  // hides cards, so moving is off until the filter is cleared.
  grip.hidden = Boolean(state.filter);

  const body = document.createElement('div');
  body.className = 'card__body';
  const text = document.createElement('p');
  text.className = 'card__text';
  text.textContent = note.text;
  const meta = document.createElement('div');
  meta.className = 'card__meta';
  const time = document.createElement('time');
  time.className = 'card__time';
  time.dateTime = new Date(note.createdAt).toISOString();
  time.textContent = relativeTime(note.createdAt);
  meta.append(time);
  // Only the decisive verdicts get a badge; neutral stays quiet so the board
  // doesn't turn into a wall of markers.
  if (note.alignment && note.alignment.verdict !== 'neutral') {
    meta.append(renderBadge(note.alignment));
  }
  body.append(text, meta);

  card.append(grip, body);
  return card;
}

function renderBadge(alignment) {
  const badge = document.createElement('span');
  const supports = alignment.verdict === 'supports';
  badge.className = `badge badge--${alignment.verdict}`;
  // Shape + text distinguish the verdicts, not colour alone.
  badge.innerHTML = supports
    ? `<svg viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M2.5 6.5 5 9l4.5-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
    : `<svg viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M6 2v5M6 9.5v.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
  badge.append(supports ? 'goal' : 'off-goal');
  badge.title = alignment.reason ?? '';
  badge.setAttribute('aria-label', `${VERDICT_LABELS[alignment.verdict]}. ${alignment.reason ?? ''}`);
  return badge;
}

/* ----------------------------------------------------------- drag (pointer) */

let drag = null;
let autoScrollFrame = null;

el.board.addEventListener('pointerdown', (event) => {
  const grip = event.target.closest('.card__grip');
  if (!grip || (event.pointerType === 'mouse' && event.button !== 0)) return;
  event.preventDefault();

  const card = grip.closest('.card');
  const list = card.parentElement;
  const rect = card.getBoundingClientRect();

  const ghost = card.cloneNode(true);
  ghost.classList.add('card--ghost');
  ghost.classList.remove('card--enter');
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  document.body.append(ghost);

  card.classList.add('card--placeholder');
  grip.setPointerCapture(event.pointerId);

  drag = {
    card,
    ghost,
    pointerId: event.pointerId,
    offsetX: event.clientX - rect.left,
    offsetY: event.clientY - rect.top,
    x: event.clientX,
    y: event.clientY,
    fromColumn: card.closest('.column').dataset.column,
    fromIndex: [...list.querySelectorAll('.card')].indexOf(card),
  };

  moveGhost();
  el.board.classList.add('board--dragging');
  haptic((h) => h.impactOccurred('light'));
  autoScrollFrame = requestAnimationFrame(autoScrollTick);
});

document.addEventListener(
  'pointermove',
  (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    drag.x = event.clientX;
    drag.y = event.clientY;
    moveGhost();
    updateDropTarget();
  },
  { passive: false },
);

document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);

function moveGhost() {
  // translate3d rather than left/top: compositor-only, no layout per frame.
  drag.ghost.style.transform = `translate3d(${drag.x - drag.offsetX}px, ${drag.y - drag.offsetY}px, 0) rotate(1.1deg)`;
}

function updateDropTarget() {
  const under = document.elementFromPoint(drag.x, drag.y);
  const column = under?.closest('.column');
  if (!column) return;

  const list = column.querySelector('.column__list');
  const siblings = [...list.querySelectorAll('.card')].filter((card) => card !== drag.card);
  const before = siblings.find((card) => {
    const rect = card.getBoundingClientRect();
    return drag.y < rect.top + rect.height / 2;
  });

  if (drag.card.parentElement !== list || drag.card.nextElementSibling !== (before ?? null)) {
    list.querySelector('.column__empty')?.remove();
    list.insertBefore(drag.card, before ?? null);
    haptic((h) => h.selectionChanged());
  }

  for (const node of el.board.querySelectorAll('.column')) {
    node.classList.toggle('column--dropzone', node === column);
  }
}

const EDGE = 56;
const SPEED = 14;

function autoScrollTick() {
  if (!drag) return;
  const board = el.board.getBoundingClientRect();
  if (drag.x < board.left + EDGE) el.board.scrollLeft -= SPEED;
  else if (drag.x > board.right - EDGE) el.board.scrollLeft += SPEED;

  const list = drag.card.parentElement;
  const listRect = list.getBoundingClientRect();
  if (drag.y < listRect.top + EDGE) list.scrollTop -= SPEED;
  else if (drag.y > listRect.bottom - EDGE) list.scrollTop += SPEED;

  autoScrollFrame = requestAnimationFrame(autoScrollTick);
}

function endDrag(event) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const { card, ghost, fromColumn, fromIndex } = drag;

  cancelAnimationFrame(autoScrollFrame);
  ghost.remove();
  el.board.classList.remove('board--dragging');
  card.classList.remove('card--placeholder');
  for (const node of el.board.querySelectorAll('.column')) node.classList.remove('column--dropzone');
  drag = null;

  const column = card.closest('.column').dataset.column;
  const index = [...card.parentElement.querySelectorAll('.card')].indexOf(card);
  if (column === fromColumn && index === fromIndex) return;

  haptic((h) => h.impactOccurred('rigid'));
  commitMove(Number(card.dataset.id), fromColumn, column, index);
}

/* --------------------------------------------------------- drag (keyboard) */

el.board.addEventListener('keydown', (event) => {
  const grip = event.target.closest('.card__grip');
  if (!grip) return;

  const step = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[event.key];
  if (!step) return;
  event.preventDefault();

  const id = Number(grip.closest('.card').dataset.id);
  const from = state.notes.get(id).column;
  const order = state.order.get(from);
  const index = order.indexOf(id);
  const columnIndex = state.columns.findIndex((column) => column.id === from);

  let to = from;
  let target = index;
  if (step === 'up') target = index - 1;
  else if (step === 'down') target = index + 1;
  else {
    const next = state.columns[columnIndex + (step === 'left' ? -1 : 1)];
    if (!next) return;
    to = next.id;
    target = Math.min(index, state.order.get(to).length);
  }
  if (to === from && (target < 0 || target >= order.length)) return;

  commitMove(id, from, to, target, { refocus: true });
});

/* ----------------------------------------------------------------- moves */

async function commitMove(id, fromColumn, column, index, { refocus = false } = {}) {
  applyLocalMove(id, fromColumn, column, index);
  render();
  if (column !== fromColumn) announce(`Moved to ${columnTitle(column)}`);
  if (refocus) {
    el.board.querySelector(`.card[data-id="${id}"] .card__grip`)?.focus();
    document.querySelector(`.card[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  try {
    await api(`/notes/${id}`, { method: 'PATCH', body: JSON.stringify({ column, index }) });
  } catch (error) {
    toast(error.message);
    await refresh();
  }
}

function applyLocalMove(id, fromColumn, toColumn, index) {
  const from = state.order.get(fromColumn);
  const at = from.indexOf(id);
  if (at !== -1) from.splice(at, 1);
  state.order.get(toColumn).splice(index, 0, id);
  state.notes.get(id).column = toColumn;
}

/* -------------------------------------------------------------- dialogs */

/** One dialog at a time; Escape, the scrim, and Telegram's Back all close it. */
let activeDialog = null;

function openDialog(root, focusTarget) {
  if (activeDialog) closeDialog();
  activeDialog = { root, returnFocusTo: document.activeElement };
  root.hidden = false;
  tg?.BackButton?.show();
  focusTarget?.focus();
}

function closeDialog() {
  if (!activeDialog) return;
  const { root, returnFocusTo } = activeDialog;
  activeDialog = null;
  root.hidden = true;
  if (root === el.sheet) state.openNoteId = null;
  tg?.BackButton?.hide();
  if (returnFocusTo?.isConnected) returnFocusTo.focus();
  else el.board.querySelector('.card')?.focus();
}

for (const root of [document.getElementById('sheet'), document.getElementById('goals-sheet')]) {
  root.addEventListener('click', (event) => {
    if (event.target.hasAttribute('data-close')) closeDialog();
  });
}

// Escape closes; Tab is trapped inside the open panel.
document.addEventListener('keydown', (event) => {
  if (!activeDialog) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeDialog();
    return;
  }
  if (event.key !== 'Tab') return;

  const panel = activeDialog.root.querySelector('.sheet__panel');
  const focusable = [...panel.querySelectorAll('button, textarea, [href], input')].filter(
    (node) => !node.disabled && node.offsetParent !== null,
  );
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

/* ------------------------------------------------------------ note sheet */

el.board.addEventListener('click', (event) => {
  const card = event.target.closest('.card');
  if (!card || event.target.closest('.card__grip')) return;
  openSheet(Number(card.dataset.id));
});

el.board.addEventListener('keydown', (event) => {
  const card = event.target.closest('.card');
  if (!card || event.target.closest('.card__grip')) return;
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  openSheet(Number(card.dataset.id));
});

function openSheet(id) {
  const note = state.notes.get(id);
  if (!note) return;
  state.openNoteId = id;

  el.sheetText.value = note.text;
  el.sheetMeta.textContent = `Captured ${formatDate(note.createdAt)}`;

  if (note.alignment) {
    const goal = state.goals.find((g) => g.id === note.alignment.goalId);
    const parts = [`${VERDICT_LABELS[note.alignment.verdict]}.`];
    if (note.alignment.reason) parts.push(note.alignment.reason);
    if (goal) parts.push(`(Goal: ${goal.text})`);
    el.sheetAlignment.textContent = parts.join(' ');
    el.sheetAlignment.dataset.verdict = note.alignment.verdict;
    el.sheetAlignment.hidden = false;
  } else {
    el.sheetAlignment.hidden = true;
  }

  el.sheetMoves.replaceChildren(
    ...state.columns.map((column) => {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.type = 'button';
      chip.textContent = column.title;
      chip.setAttribute('aria-pressed', String(column.id === note.column));
      chip.addEventListener('click', () => moveTo(id, column.id));
      return chip;
    }),
  );

  openDialog(el.sheet, el.sheetText);
}

const closeSheet = closeDialog;

async function moveTo(id, column) {
  const note = state.notes.get(id);
  if (note.column === column) return closeSheet();
  const from = note.column;
  closeSheet();
  await commitMove(id, from, column, 0);
}

el.sheetSave.addEventListener('click', async () => {
  const id = state.openNoteId;
  const text = el.sheetText.value.trim();
  if (!id || !text) return;
  closeSheet();
  try {
    const note = await api(`/notes/${id}`, { method: 'PATCH', body: JSON.stringify({ text }) });
    state.notes.set(note.id, note);
    render();
  } catch (error) {
    toast(error.message);
  }
});

el.sheetDelete.addEventListener('click', async () => {
  const id = state.openNoteId;
  if (!id) return;
  if (!(await confirmDelete())) return;
  closeSheet();
  try {
    await api(`/notes/${id}`, { method: 'DELETE' });
    state.notes.delete(id);
    for (const ids of state.order.values()) {
      const at = ids.indexOf(id);
      if (at !== -1) ids.splice(at, 1);
    }
    render();
    announce('Note deleted');
  } catch (error) {
    toast(error.message);
  }
});

function confirmDelete() {
  if (tg?.showConfirm) {
    return new Promise((resolve) => tg.showConfirm('Delete this note?', resolve));
  }
  return Promise.resolve(window.confirm('Delete this note?'));
}

/* ---------------------------------------------------------------- goals */

el.goalsOpen.addEventListener('click', () => {
  renderGoals();
  openDialog(el.goalsSheet, el.goalInput);
});

function renderGoals() {
  if (state.goals.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'goals__empty';
    empty.textContent = 'No goals yet — add what you actually want to achieve.';
    el.goalsList.replaceChildren(empty);
  } else {
    el.goalsList.replaceChildren(
      ...state.goals.map((goal) => {
        const item = document.createElement('li');
        item.className = 'goals__item';
        const text = document.createElement('span');
        text.className = 'goals__text';
        text.textContent = goal.text;
        const remove = document.createElement('button');
        remove.className = 'goals__remove';
        remove.type = 'button';
        remove.setAttribute('aria-label', `Delete goal: ${goal.text}`);
        remove.innerHTML = `<svg viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
        remove.addEventListener('click', () => removeGoal(goal.id));
        item.append(text, remove);
        return item;
      }),
    );
  }
  el.alignmentCheck.disabled = state.goals.length === 0;
  el.alignmentCheck.title = state.alignmentAvailable
    ? ''
    : 'Not configured on the server (needs an API key)';
}

el.goalForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = el.goalInput.value.trim();
  if (!text) return;
  el.goalInput.value = '';
  try {
    const goal = await api('/goals', { method: 'POST', body: JSON.stringify({ text }) });
    state.goals.push(goal);
    renderGoals();
    // A new goal makes every stored verdict stale server-side; drop the
    // badges locally too so the board never shows judgments against old goals.
    await refresh();
  } catch (error) {
    toast(error.message);
    el.goalInput.value = text;
  }
});

async function removeGoal(id) {
  try {
    await api(`/goals/${id}`, { method: 'DELETE' });
    state.goals = state.goals.filter((goal) => goal.id !== id);
    renderGoals();
    await refresh();
  } catch (error) {
    toast(error.message);
  }
}

el.alignmentCheck.addEventListener('click', async () => {
  const button = el.alignmentCheck;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    // Batches are capped server-side; keep going until nothing is stale.
    let result;
    do {
      result = await api('/alignment/check', { method: 'POST' });
    } while (result.remaining > 0);

    loadBoard({
      columns: state.columns,
      notes: result.notes,
      goals: state.goals,
      alignmentAvailable: state.alignmentAvailable,
    });
    render();
    closeDialog();

    const counts = { supports: 0, neutral: 0, conflicts: 0 };
    for (const note of result.notes) if (note.alignment) counts[note.alignment.verdict] += 1;
    const summary = `${counts.supports} support your goals · ${counts.conflicts} pull away · ${counts.neutral} neutral`;
    toast(summary);
    announce(summary);
    haptic((h) => h.notificationOccurred('success'));
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = state.goals.length === 0;
    button.textContent = label;
  }
});

/* -------------------------------------------------------------- capture */

el.capture.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = el.captureInput.value.trim();
  if (!text) return;
  const button = el.capture.querySelector('.capture__submit');
  el.captureInput.value = '';
  autoGrow();
  button.disabled = true;
  try {
    const note = await api('/notes', { method: 'POST', body: JSON.stringify({ text }) });
    state.notes.set(note.id, note);
    state.order.get(note.column).unshift(note.id);
    render();
    announce(`Added to ${columnTitle(note.column)}`);
    haptic((h) => h.notificationOccurred('success'));
  } catch (error) {
    toast(error.message);
    el.captureInput.value = text;
    autoGrow();
  } finally {
    button.disabled = false;
  }
});

el.captureInput.addEventListener('input', autoGrow);
el.captureInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    el.capture.requestSubmit();
  }
});

function autoGrow() {
  el.captureInput.style.height = 'auto';
  el.captureInput.style.height = `${el.captureInput.scrollHeight}px`;
}

el.search.addEventListener('input', () => {
  state.filter = el.search.value.trim().toLowerCase();
  render();
});

/* --------------------------------------------------------------- helpers */

function haptic(fn) {
  try {
    if (tg?.HapticFeedback) fn(tg.HapticFeedback);
  } catch {
    /* haptics are best-effort */
  }
}

function announce(message) {
  el.live.textContent = message;
}

let toastTimer = null;
function toast(message) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 2600);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function relativeTime(ms) {
  const age = Date.now() - ms;
  if (age < MINUTE) return 'just now';
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m ago`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h ago`;
  if (age < 7 * DAY) return `${Math.floor(age / DAY)}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatDate(ms) {
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function refresh({ stagger = false } = {}) {
  loadBoard(await api('/board'));
  render({ stagger });
}

/* ------------------------------------------------------------------ boot */

tg?.ready();
tg?.expand();
// Without this, a downward swipe inside the board can close the Mini App.
if (tg?.isVersionAtLeast?.('7.7')) tg.disableVerticalSwipes();
tg?.BackButton?.onClick(closeSheet);

renderSkeleton();
refresh({ stagger: true }).catch((error) => {
  const message = document.createElement('p');
  message.className = 'column__empty';
  message.textContent = `Could not load the board: ${error.message}`;
  el.board.replaceChildren(message);
});
