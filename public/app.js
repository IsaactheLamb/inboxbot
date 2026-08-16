const tg = window.Telegram?.WebApp;

const state = {
  columns: [],
  /** id -> note */
  notes: new Map(),
  /** columnId -> ordered array of note ids. This, not the server's `position`,
   *  is what the board renders from, so a drag never has to wait on a round
   *  trip to look right. */
  order: new Map(),
  filter: '',
  openNoteId: null,
  /** Restored when the sheet closes, so keyboard focus never gets stranded. */
  returnFocusTo: null,
};

const el = {
  board: document.getElementById('board'),
  search: document.getElementById('search'),
  live: document.getElementById('live'),
  capture: document.getElementById('capture'),
  captureInput: document.getElementById('capture-input'),
  sheet: document.getElementById('sheet'),
  sheetPanel: document.querySelector('.sheet__panel'),
  sheetText: document.getElementById('sheet-text'),
  sheetMeta: document.getElementById('sheet-meta'),
  sheetMoves: document.getElementById('sheet-moves'),
  sheetSave: document.getElementById('sheet-save'),
  sheetDelete: document.getElementById('sheet-delete'),
  toast: document.getElementById('toast'),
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
  const time = document.createElement('time');
  time.className = 'card__time';
  time.dateTime = new Date(note.createdAt).toISOString();
  time.textContent = relativeTime(note.createdAt);
  body.append(text, time);

  card.append(grip, body);
  return card;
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

/* ---------------------------------------------------------------- sheet */

el.board.addEventListener('click', (event) => {
  const card = event.target.closest('.card');
  if (!card || event.target.closest('.card__grip')) return;
  openSheet(Number(card.dataset.id), card);
});

el.board.addEventListener('keydown', (event) => {
  const card = event.target.closest('.card');
  if (!card || event.target.closest('.card__grip')) return;
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  openSheet(Number(card.dataset.id), card);
});

function openSheet(id, source) {
  const note = state.notes.get(id);
  if (!note) return;
  state.openNoteId = id;
  state.returnFocusTo = source ?? null;

  el.sheetText.value = note.text;
  el.sheetMeta.textContent = `Captured ${formatDate(note.createdAt)}`;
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

  el.sheet.hidden = false;
  tg?.BackButton?.show();
  el.sheetText.focus();
}

function closeSheet() {
  if (el.sheet.hidden) return;
  el.sheet.hidden = true;
  state.openNoteId = null;
  tg?.BackButton?.hide();
  state.returnFocusTo?.isConnected
    ? state.returnFocusTo.focus()
    : el.board.querySelector('.card')?.focus();
  state.returnFocusTo = null;
}

el.sheet.addEventListener('click', (event) => {
  if (event.target.hasAttribute('data-close')) closeSheet();
});

// Escape closes; Tab is trapped inside the panel while it is open.
document.addEventListener('keydown', (event) => {
  if (el.sheet.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeSheet();
    return;
  }
  if (event.key !== 'Tab') return;

  const focusable = [...el.sheetPanel.querySelectorAll('button, textarea, [href], input')].filter(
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
