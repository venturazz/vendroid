// Right tool window (like Android Studio's): one docked panel with tabs ✨ AI | 📱 Device, so the
// two never eat the screen width at the same time, and three widths: Normal (35 % of the window,
// at least 420 px, or what you dragged), Wide (55 %, file sidebar hidden) and Focus (the panel takes
// the editor area). Emits `right-changed` {open, tab, mode}.
import { $, emit, pref, setPref } from './core.js';

const TABS = { ai: 'aipanel', device: 'devpanel' };
let state = { open: false, tab: pref('rightTab', 'ai'), mode: pref('rightMode', 'normal') };

export const rightState = () => ({ ...state });

function apply() {
  const rp = $('rightpanel');
  rp.hidden = !state.open;
  $('rpResizer').hidden = !state.open || state.mode === 'focus';
  for (const [tab, id] of Object.entries(TABS)) $(id).hidden = !state.open || state.tab !== tab;
  document.querySelectorAll('#rightpanel [data-rtab]').forEach((b) => b.classList.toggle('active', b.dataset.rtab === state.tab));
  document.querySelectorAll('#rightpanel [data-rmode]').forEach((b) => b.classList.toggle('active', b.dataset.rmode === state.mode));
  rp.classList.toggle('wide', state.mode === 'wide');
  document.body.classList.toggle('rp-wide', state.open && state.mode === 'wide');
  document.body.classList.toggle('rp-focus', state.open && state.mode === 'focus');
  $('btnAiToggle').classList.toggle('on', state.open && state.tab === 'ai');
  $('btnDevToggle').classList.toggle('on', state.open && state.tab === 'device');
  setPref('rightOpen', state.open);
  setPref('rightTab', state.tab);
  setPref('rightMode', state.mode);
  emit('right-changed', rightState());
}

/** Show a tab. reveal: on phones, switch the bottom navigation to it. */
export function showRight(tab, { reveal = true } = {}) {
  state = { ...state, open: true, tab };
  apply();
  if (reveal) emit('reveal', tab);
}
export function hideRight({ reveal = true } = {}) {
  if (!state.open) return;
  state = { ...state, open: false };
  apply();
  if (reveal) emit('reveal', 'code');
}
/** Toggle one tab: closed or another tab -> show it; this tab shown -> close. */
export function toggleRight(tab, show, opts) {
  const isShown = state.open && state.tab === tab;
  const want = show === undefined ? !isShown : show;
  if (want) showRight(tab, opts);
  else if (isShown) hideRight(opts);
}
export function setRightMode(mode) {
  if (!['normal', 'wide', 'focus'].includes(mode) || mode === state.mode) return;
  state = { ...state, mode };
  apply();
}
export const toggleFocus = () => {
  if (!state.open) showRight(state.tab);
  setRightMode(state.mode === 'focus' ? 'normal' : 'focus');
};

document.querySelectorAll('#rightpanel [data-rtab]').forEach((b) => b.addEventListener('click', () => showRight(b.dataset.rtab)));
document.querySelectorAll('#rightpanel [data-rmode]').forEach((b) => b.addEventListener('click', () => setRightMode(b.dataset.rmode)));
$('rpClose').addEventListener('click', () => hideRight());
$('rpResizer').addEventListener('dblclick', () => setRightMode(state.mode === 'wide' ? 'normal' : 'wide'));
