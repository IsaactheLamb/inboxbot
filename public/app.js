const tg = window.Telegram?.WebApp;

const state = {
  columns: [],
  /** id -> note */
  notes: new Map(),
  /** columnId -> ordered array of note ids. This, not the server's `position`,
   *  is what the board renders from, so a drag never has to wait for a round
   *  trip to look right. */
  order: new Map(),
  filter: '',
  openNoteId: null,
};

const el = {
  board: document.getElementById('board'),
  search: document.getElementById('search'),
  capture: document.getElementById('capture'),
  captureInput: document.getElementById('capture-input'),
  sheet: document.getElementById('sheet'),
  sheetText: document.getElementById('sheet-text'),
  sheetMeta: document.getElementById('sheet-meta'),
  sheetMoves: document.getElementById('sheet-moves'),
  sheetSave: document.getElementById('sheet-save'),
  sheetDelete: document.getElementById('sheet-delete'),
  toast: document.getElementById('toast'),
};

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

const matchesFilter = (note) =>
  !state.filter || note.text.toLowerCase().includes(state.filter);

/* --------------------------------------------------------------- render */

function render() {
  const scrollLeft = el.board.scrollLeft;
  el.board.replaceChildren(...state.columns.map(renderColumn));
  el.board.scrollLeft = scrollLeft;
}

function renderColumn(column) {
  const ids = state.order.get(column.id) ?? [];
  const notes = ids.map((id) => state.notes.get(id)).filter(Boolean);
  const visible = notes.filter(matchesFilter);

  const node = document.createElement('section');
  node.className = 'column';
  node.dataset.column = column.id;

  const head = document.createElement('div');
  head.className = 'column__head';
  head.innerHTML = `<h2 class="column__title"></h2><span class="column__count"></span>`;
  head.querySelector('.column__title').textContent = column.title;
  head.querySelector('.column__count').textContent = state.filter
    ? `${visible.length}/${notes.length}`
    : String(notes.length);

  const list = document.createElement('div');
  list.className = 'column__list';
  if (visible.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'column__empty';
    empty.textContent = state.filter ? 'No matches' : column.hint;
    list.append(empty);
  } else {
    list.append(...visible.map(renderCard));
  }

  node.append(head, list);
  return node;
}

function renderCard(note) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.id = String(note.id);

  const grip = document.createElement('button');
  grip.className = 'card__grip';
  grip.type = 'button';
  grip.textContent = '⠿';
  grip.setAttribute('aria-label', 'Drag to move');
  // Index computed from the DOM would not match the real list while a filter
  // hides cards, so dragging is off until the filter is cleared.
  grip.hidden = Boolean(state.filter);

  const text = document.createElement('div');
  text.className = 'card__text card__text--clamped';
  text.textContent = note.text;

  card.append(grip, text);
  return card;
}

/* ----------------------------------------------------------------- drag */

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
  ghost.style.width = `${rect.width}px`;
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

document.addEventListener('pointermove', (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  event.preventDefault();
  drag.x = event.clientX;
  drag.y = event.clientY;
  moveGhost();
  updateDropTarget();
}, { passive: false });

document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);

function moveGhost() {
  drag.ghost.style.left = `${drag.x - drag.offsetX}px`;
  drag.ghost.style.top = `${drag.y - drag.offsetY}px`;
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

async function endDrag(event) {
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

  const id = Number(card.dataset.id);
  applyLocalMove(id, fromColumn, column, index);
  render();
  haptic((h) => h.impactOccurred('rigid'));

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
  openSheet(Number(card.dataset.id));
});

function openSheet(id) {
  const note = state.notes.get(id);
  if (!note) return;
  state.openNoteId = id;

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
}

function closeSheet() {
  el.sheet.hidden = true;
  state.openNoteId = null;
  tg?.BackButton?.hide();
}

el.sheet.addEventListener('click', (event) => {
  if (event.target.hasAttribute('data-close')) closeSheet();
});

async function moveTo(id, column) {
  const note = state.notes.get(id);
  if (note.column === column) return closeSheet();
  applyLocalMove(id, note.column, column, 0);
  render();
  closeSheet();
  try {
    await api(`/notes/${id}`, { method: 'PATCH', body: JSON.stringify({ column, index: 0 }) });
  } catch (error) {
    toast(error.message);
    await refresh();
  }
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
  const confirmed = await confirmDelete();
  if (!confirmed) return;
  closeSheet();
  try {
    await api(`/notes/${id}`, { method: 'DELETE' });
    state.notes.delete(id);
    for (const ids of state.order.values()) {
      const at = ids.indexOf(id);
      if (at !== -1) ids.splice(at, 1);
    }
    render();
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
  el.captureInput.value = '';
  autoGrow();
  try {
    const note = await api('/notes', { method: 'POST', body: JSON.stringify({ text }) });
    state.notes.set(note.id, note);
    state.order.get(note.column).unshift(note.id);
    render();
  } catch (error) {
    toast(error.message);
    el.captureInput.value = text;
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

let toastTimer = null;
function toast(message) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 2600);
}

function formatDate(ms) {
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function refresh() {
  loadBoard(await api('/board'));
  render();
}

/* ------------------------------------------------------------------ boot */

tg?.ready();
tg?.expand();
// Without this, a downward swipe inside the board can close the Mini App.
if (tg?.isVersionAtLeast?.('7.7')) tg.disableVerticalSwipes();
tg?.BackButton?.onClick(closeSheet);

refresh().catch((error) => {
  el.board.innerHTML = `<p class="column__empty"></p>`;
  el.board.querySelector('p').textContent = `Could not load the board: ${error.message}`;
});
