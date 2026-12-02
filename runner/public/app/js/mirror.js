// Running Devices panel (like Android Studio's): live phone screen decoded with WebCodecs from the
// runner's raw H.264 stream, plus touch/scroll/keyboard input and a device toolbar.
// The stream only runs while the panel is visible, "Live" is on and the tab is in the foreground.
// Without WebCodecs H.264 (or with Live off) the panel shows on-demand screenshots, which are
// still tappable.
import { $, app, api, el, toast, guard, on, emit, pref, setPref, reportNet, prompt } from './core.js';
import { toggleRight } from './rightpanel.js';

const TEXT_OK = /^[A-Za-z0-9 .,@:/+\-=?!#_]{1,200}$/;
const canDecode = typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined';
let open = false;
let session = null; // live stream state
let noCodec = !canDecode ? 'This browser has no WebCodecs video decoder (use Chrome, Edge or a recent Safari/Firefox)' : null;
let retryTimer = null;
let retryDelay = 1500;
let shotUrl = null;

const panel = () => $('devpanel');
const visible = () => open && !panel().hidden && panel().getClientRects().length > 0 && !document.hidden;
const serial = () => $('mrSerial').value;
const liveWanted = () => $('mrLive').checked && app.cfg.liveDisplay !== false && !noCodec;

// ---------------------------------------------------------------- panel chrome
export function toggleDevPanel(show, opts) { toggleRight('device', show, opts); }
on('right-changed', (st) => { open = st.open && st.tab === 'device'; setTimeout(sync); });
$('btnDevToggle').addEventListener('click', () => toggleDevPanel());
on('open-device', () => toggleDevPanel(true));
// The 📱 badge in the top bar opens the panel too (it is where people look for the phone).
$('devBadge').addEventListener('click', () => { if (app.project) toggleDevPanel(true); else toast('Open a project to see the phone screen'); });

on('devices', (devs) => {
  const sel = $('mrSerial');
  const ok = devs.filter((d) => d.state === 'device');
  const sig = ok.map((d) => d.serial).join(',');
  if (sel.dataset.sig !== sig) {
    const cur = sel.value || pref('mrSerial', '');
    sel.dataset.sig = sig;
    sel.textContent = '';
    for (const d of ok) sel.append(new Option(`${(d.model || d.serial).replace(/_/g, ' ')}`, d.serial));
    if (!ok.length) sel.append(new Option('No phone connected', ''));
    if (ok.some((d) => d.serial === cur)) sel.value = cur;
  }
  sync();
});
$('mrSerial').addEventListener('change', () => { setPref('mrSerial', serial()); restart(); });
$('mrLive').checked = pref('mrLive', true);
$('mrLive').addEventListener('change', () => { setPref('mrLive', $('mrLive').checked); restart(); });
$('mrQuality').value = pref('mrQuality', 'normal');
$('mrQuality').addEventListener('change', guard(async () => {
  setPref('mrQuality', $('mrQuality').value);
  if (session) await api('/api/devices/mirror/quality', { method: 'POST', body: { serial: session.serial, quality: $('mrQuality').value } });
}));
document.addEventListener('visibilitychange', () => sync());
window.addEventListener('hashchange', () => setTimeout(sync, 50));
on('reveal', () => setTimeout(sync, 50));

function hint(text, kind = '') {
  const h = $('mrHint');
  h.textContent = text || '';
  h.className = `mr-hint ${kind}`;
  h.hidden = !text;
}
function applyCaps() {
  const off = app.cfg.liveDisplay === false;
  $('mrLive').disabled = off || !!noCodec;
  $('mrLive').parentElement.title = off ? 'Disabled on the runner (LIVE_DISPLAY=off)' : noCodec || 'Stream the screen live (uses about 1-3 Mbps of the phone\'s upload)';
  $('mrQuality').disabled = !liveWanted();
}

/** Start or stop whatever the current state asks for. Cheap; call it on any change. */
function sync() {
  applyCaps();
  const want = visible() && !!serial();
  if (!want) { stopLive(); clearTimeout(retryTimer); return; }
  if (liveWanted()) {
    if (!session || session.serial !== serial()) { stopLive(); startLive(); }
  } else {
    stopLive();
    showView('img');
    if (!$('mrImg').src || $('mrImg').dataset.serial !== serial()) refreshShot();
  }
}
function restart() { stopLive(); clearTimeout(retryTimer); retryDelay = 1500; sync(); }

function showView(which) {
  $('mrCanvas').hidden = which !== 'canvas';
  $('mrImg').hidden = which !== 'img';
  fit();
}

// ---------------------------------------------------------------- screenshot mode
async function refreshShot() {
  const s = serial();
  if (!s) return;
  hint(liveWanted() ? '' : 'Screenshot mode: tap to control, ⟳ to refresh');
  try {
    const r = await fetch(`/api/devices/screenshot?serial=${encodeURIComponent(s)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const url = URL.createObjectURL(await r.blob());
    if (shotUrl) URL.revokeObjectURL(shotUrl);
    shotUrl = url;
    $('mrImg').src = url;
    $('mrImg').dataset.serial = s;
  } catch (e) { hint(`Screenshot failed: ${e.message}`, 'err'); }
}
$('mrImg').addEventListener('load', fit);

// ---------------------------------------------------------------- live stream
function stopLive() {
  const s = session;
  if (!s) return;
  session = null;
  s.ac.abort();
  clearInterval(s.statTimer);
  clearTimeout(s.flushTimer);
  try { if (s.decoder && s.decoder.state !== 'closed') s.decoder.close(); } catch { /* closed */ }
  s.latest?.close();
}

function makeDecoder(s) {
  s.decoder = new VideoDecoder({
    output: (frame) => {
      if (session !== s) { frame.close(); return; }
      s.latest?.close();
      s.latest = frame;
      s.frames++;
      if (!s.drawQueued) { s.drawQueued = true; requestAnimationFrame(() => draw(s)); }
    },
    error: (e) => decodeFailed(s, e),
  });
  s.configured = null;
  s.waitingKey = true;
}

function decodeFailed(s, e) {
  if (session !== s) return;
  s.decodeErrors = (s.decodeErrors || 0) + 1;
  if (e?.name === 'NotSupportedError' || s.decodeErrors > 5) {
    noCodec = e?.name === 'NotSupportedError' ? 'This browser cannot decode H.264 video' : 'Live video keeps failing to decode';
    stopLive();
    $('mrLive').checked = false;
    hint(`${noCodec}. Showing screenshots instead.`, 'err');
    sync();
    return;
  }
  makeDecoder(s); // fresh decoder, wait for the next key frame, ask the runner for one now
  api('/api/devices/mirror/keyframe', { method: 'POST', body: { serial: s.serial } }).catch(() => {});
}

function draw(s) {
  s.drawQueued = false;
  const f = s.latest;
  if (session !== s || !f) return;
  const c = $('mrCanvas');
  if (c.width !== f.displayWidth || c.height !== f.displayHeight) { c.width = f.displayWidth; c.height = f.displayHeight; fit(); }
  c.getContext('2d').drawImage(f, 0, 0);
  if (!s.shown) { s.shown = true; hint(''); showView('canvas'); retryDelay = 1500; }
}

const hex2 = (n) => n.toString(16).padStart(2, '0');
const SC = new Uint8Array([0, 0, 0, 1]);
function handleNal(s, nal) {
  if (!nal.length) return;
  const type = nal[0] & 0x1f;
  if (type === 7) {
    const codec = `avc1.${hex2(nal[1])}${hex2(nal[2])}${hex2(nal[3])}`;
    if (s.configured !== codec) {
      try {
        if (s.decoder.state === 'closed') makeDecoder(s);
        s.decoder.configure({ codec, optimizeForLatency: true });
        s.configured = codec;
        s.waitingKey = true;
      } catch (e) { decodeFailed(s, e); return; }
    }
    s.prefix = [nal];
    return;
  }
  if (type !== 1 && type !== 5) { s.prefix.push(nal); return; }
  if (!s.configured || s.decoder.state !== 'configured') { s.prefix = []; return; }
  if (s.waitingKey && type !== 5) { s.prefix = []; return; }
  // The decoder falling far behind (slow device): drop to the next key frame instead of lagging.
  if (s.decoder.decodeQueueSize > 20 && type !== 5) {
    s.prefix = [];
    if (!s.waitingKey) { s.waitingKey = true; api('/api/devices/mirror/keyframe', { method: 'POST', body: { serial: s.serial } }).catch(() => {}); }
    return;
  }
  const parts = [...s.prefix, nal];
  const data = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  let o = 0;
  for (const p of parts) { data.set(SC, o); data.set(p, o + 4); o += 4 + p.length; }
  s.prefix = [];
  s.ts += 33_333;
  try {
    s.decoder.decode(new EncodedVideoChunk({ type: type === 5 ? 'key' : 'delta', timestamp: s.ts, data }));
    if (type === 5) s.waitingKey = false;
  } catch (e) { decodeFailed(s, e); }
}

/** Split Annex-B bytes into NAL units. The tail is kept until the next start code (or ~90 ms of quiet). */
function feed(s, chunk) {
  const buf = s.buf.length ? concat(s.buf, chunk) : chunk;
  let start = s.bufHasStart ? 0 : -1; // the kept tail is the start of an unfinished NAL
  let i = 0;
  const n = buf.length;
  while (i + 2 < n) {
    if (buf[i + 2] > 1) { i += 3; continue; }
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      const sc = i > 0 && buf[i - 1] === 0 ? i - 1 : i;
      if (start >= 0) handleNal(s, buf.subarray(start, sc));
      start = i + 3;
      i += 3;
    } else i++;
  }
  if (start >= 0) { s.buf = buf.slice(start); s.bufHasStart = true; } else s.buf = buf.length > (1 << 20) ? new Uint8Array(0) : buf.slice();
  clearTimeout(s.flushTimer);
  // A static screen sends no next frame, so the last one would wait for a start code that never
  // comes: after a short quiet gap, treat the tail as complete.
  s.flushTimer = setTimeout(() => {
    if (session === s && s.bufHasStart && s.buf.length) { handleNal(s, s.buf); s.buf = new Uint8Array(0); s.bufHasStart = false; }
  }, 90);
}
function concat(a, b) {
  const c = new Uint8Array(a.length + b.length);
  c.set(a);
  c.set(b, a.length);
  return c;
}

async function startLive() {
  const s = { serial: serial(), ac: new AbortController(), buf: new Uint8Array(0), prefix: [], ts: 0, frames: 0, bytes: 0, lastStat: performance.now(), lastFrames: 0, lastBytes: 0 };
  session = s;
  makeDecoder(s);
  hint('Connecting to the phone…');
  showView('canvas');
  s.statTimer = setInterval(() => stats(s), 2000);
  let r;
  try {
    r = await fetch(`/api/devices/mirror/stream?serial=${encodeURIComponent(s.serial)}&quality=${encodeURIComponent($('mrQuality').value)}`, { signal: s.ac.signal, cache: 'no-store' });
  } catch (e) {
    if (s.ac.signal.aborted) return;
    reportNet('mirror', 'live display stream', e.message);
    return retry(s, 'Connection failed');
  }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    stopLive();
    hint(j.error || `HTTP ${r.status}`, 'err');
    return;
  }
  const reader = r.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || session !== s) break;
      s.bytes += value.length;
      feed(s, value);
    }
  } catch (e) {
    if (s.ac.signal.aborted) return;
    reportNet('mirror', 'live display stream', e.message);
  }
  if (session !== s) return;
  // ended by the runner: an encoder error, or the connection dropped
  let st = null;
  try { st = await api(`/api/devices/mirror/status?serial=${encodeURIComponent(s.serial)}`); } catch { /* ignore */ }
  if (st?.error) { stopLive(); hint(`Live display stopped: ${st.error}`, 'err'); return; }
  retry(s, 'Stream ended');
}
function retry(s, why) {
  if (session !== s) return;
  stopLive();
  hint(`${why}: reconnecting in ${Math.round(retryDelay / 1000)} s…`, 'warn');
  clearTimeout(retryTimer);
  retryTimer = setTimeout(sync, retryDelay);
  retryDelay = Math.min(15_000, retryDelay * 2);
}

async function stats(s) {
  if (session !== s) return;
  const now = performance.now();
  const dt = (now - s.lastStat) / 1000;
  const fps = Math.round((s.frames - s.lastFrames) / dt);
  const mbps = ((s.bytes - s.lastBytes) * 8) / dt / 1e6;
  s.lastStat = now; s.lastFrames = s.frames; s.lastBytes = s.bytes;
  let st = {};
  try { st = await api(`/api/devices/mirror/status?serial=${encodeURIComponent(s.serial)}`); } catch { /* ignore */ }
  if (session !== s) return;
  const parts = [`${mbps.toFixed(1)} Mbps`, `${fps} fps`];
  if (st.size) parts.push(`${st.size.w}×${st.size.h}`);
  if (st.paused) parts.push(`⏸ paused while ${st.paused}`);
  if (st.autoLowered) parts.push(`↓ quality lowered (${st.quality})`);
  $('mrStat').textContent = parts.join(' · ');
  $('mrStat').title = 'Frames are only sent when the screen changes, so a still screen shows 0 fps.';
  if (st.inputError) hint(st.inputError, 'err');
}

// ---------------------------------------------------------------- input
function target() { return $('mrCanvas').hidden ? $('mrImg') : $('mrCanvas'); }
function norm(ev) {
  const r = target().getBoundingClientRect();
  return { x: Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)) };
}
const send = (body) => api('/api/devices/mirror/input', { method: 'POST', body: { serial: serial(), ...body } })
  .then(() => { if (!session) setTimeout(refreshShot, 700); })
  .catch((e) => toast(e.message, 'err'));

let down = null;
for (const id of ['mrCanvas', 'mrImg']) {
  const v = $(id);
  v.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    v.setPointerCapture(ev.pointerId);
    v.focus({ preventScroll: true });
    down = { ...norm(ev), px: ev.clientX, py: ev.clientY, t: performance.now() };
  });
  v.addEventListener('pointerup', (ev) => {
    if (!down) return;
    const p = norm(ev);
    const dt = performance.now() - down.t;
    const moved = Math.hypot(ev.clientX - down.px, ev.clientY - down.py) > 8;
    if (!moved && dt < 450) send({ type: 'tap', x: p.x, y: p.y });
    else if (!moved) send({ type: 'swipe', x1: p.x, y1: p.y, x2: p.x, y2: p.y, ms: Math.min(2000, Math.round(dt)) }); // long press
    else send({ type: 'swipe', x1: down.x, y1: down.y, x2: p.x, y2: p.y, ms: Math.max(60, Math.min(1500, Math.round(dt))) });
    down = null;
  });
  v.addEventListener('pointercancel', () => { down = null; });
  v.addEventListener('contextmenu', (ev) => { ev.preventDefault(); send({ type: 'key', key: 'back' }); });
  let wheel = 0;
  let wheelTimer = null;
  v.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    wheel += ev.deltaY;
    if (wheelTimer) return;
    wheelTimer = setTimeout(() => {
      const d = Math.max(-0.35, Math.min(0.35, wheel / 1200));
      wheel = 0;
      wheelTimer = null;
      if (Math.abs(d) > 0.02) send({ type: 'swipe', x1: 0.5, y1: 0.5 + d / 2, x2: 0.5, y2: 0.5 - d / 2, ms: 180 });
    }, 160);
  }, { passive: false });
  // keyboard while the screen has focus
  let typed = '';
  let typeTimer = null;
  v.addEventListener('keydown', (ev) => {
    const keyMap = { Escape: 'back', Backspace: 'del', Enter: 'enter', Tab: 'tab' };
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (keyMap[ev.key]) { ev.preventDefault(); flushTyped(); send({ type: 'key', key: keyMap[ev.key] }); return; }
    if (ev.key.length === 1 && TEXT_OK.test(ev.key)) {
      ev.preventDefault();
      typed += ev.key;
      clearTimeout(typeTimer);
      typeTimer = setTimeout(flushTyped, 250);
    }
  });
  function flushTyped() {
    clearTimeout(typeTimer);
    if (typed) send({ type: 'text', text: typed.slice(0, 200) });
    typed = '';
  }
}

document.querySelectorAll('#devpanel [data-key]').forEach((b) => b.addEventListener('click', () => send({ type: 'key', key: b.dataset.key })));
$('mrType').addEventListener('click', guard(async () => {
  const t = await prompt('Type on the phone', { text: 'Letters, digits, spaces and . , @ : / + - = ? ! # _ (the focused text field receives it).', okLabel: 'Type' });
  if (!t) return;
  if (!TEXT_OK.test(t)) throw new Error('Only letters, digits, spaces and . , @ : / + - = ? ! # _ can be typed');
  await send({ type: 'text', text: t });
}));
$('mrRefresh').addEventListener('click', () => {
  if (session) api('/api/devices/mirror/keyframe', { method: 'POST', body: { serial: session.serial } }).catch(() => {});
  else if (liveWanted()) restart();
  else refreshShot();
});
// ---------------------------------------------------------------- screenshots
// 📷 adds a thumbnail (last 10, kept in this tab only). While live, the picture comes from the
// stream (instant, no extra load on the phone's upload); otherwise from adb screencap.
const shots = [];
let current = null;
async function capture() {
  const s = serial();
  if (!s) throw new Error('No phone connected');
  let blob;
  if (session?.shown) blob = await new Promise((r) => $('mrCanvas').toBlob(r, 'image/png'));
  if (!blob) {
    const r = await fetch(`/api/devices/screenshot?serial=${encodeURIComponent(s)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`Screenshot failed (HTTP ${r.status})`);
    blob = await r.blob();
  }
  const bmp = await createImageBitmap(blob);
  const item = { blob, url: URL.createObjectURL(blob), w: bmp.width, h: bmp.height, at: new Date() };
  bmp.close();
  shots.unshift(item);
  while (shots.length > 10) URL.revokeObjectURL(shots.pop().url);
  renderShots();
  toast('Screenshot added below the screen: click it to save or send to the AI', 'ok');
}
function renderShots() {
  const box = $('mrShots');
  box.textContent = '';
  box.hidden = !shots.length;
  for (const it of shots) box.append(el('img', { src: it.url, alt: 'Screenshot', title: `${it.at.toLocaleTimeString()} · ${it.w}×${it.h}`, onclick: () => openShot(it) }));
}
function openShot(it) {
  current = it;
  $('shImg').src = it.url;
  $('shBody').classList.remove('zoom');
  $('shTitle').textContent = `Screenshot ${it.at.toLocaleTimeString()}`;
  $('shMeta').textContent = `${it.w}×${it.h} · PNG ${Math.round(it.blob.size / 1024)} kB`;
  $('dlgShot').showModal();
}
/** JPEG at most `maxW` px wide: small enough to share or send to a model. */
async function toJpeg(blob, maxW = 1080, q = 0.85) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, maxW / bmp.width);
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return new Promise((r) => c.toBlob(r, 'image/jpeg', q));
}
const stamp = (d) => d.toISOString().replace(/[:.]/g, '-');
function download(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('mrShot').addEventListener('click', guard(capture));
$('shImg').addEventListener('click', () => $('shBody').classList.toggle('zoom'));
$('shZoom').addEventListener('click', () => $('shBody').classList.toggle('zoom'));
$('shSaveJpg').addEventListener('click', guard(async () => {
  const j = await toJpeg(current.blob);
  download(j, `screen-${stamp(current.at)}.jpg`);
  toast(`Saved JPEG (${Math.round(j.size / 1024)} kB)`, 'ok');
}));
$('shSavePng').addEventListener('click', () => download(current.blob, `screen-${stamp(current.at)}.png`));
$('shDelete').addEventListener('click', () => {
  const i = shots.indexOf(current);
  if (i >= 0) { URL.revokeObjectURL(shots[i].url); shots.splice(i, 1); }
  $('dlgShot').close();
  renderShots();
});
$('shToAi').addEventListener('click', guard(async () => {
  const j = await toJpeg(current.blob, 1080, 0.8);
  const dataUrl = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(j); });
  $('dlgShot').close();
  emit('ai-attach-image', { dataUrl, label: `screen ${current.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` });
}));

// ---------------------------------------------------------------- layout: keep the phone's aspect ratio
function fit() {
  const stage = $('mrStage');
  const v = target();
  const w = v.tagName === 'CANVAS' ? v.width : v.naturalWidth;
  const h = v.tagName === 'CANVAS' ? v.height : v.naturalHeight;
  if (!w || !h) return;
  const box = stage.getBoundingClientRect();
  const pad = 16;
  const scale = Math.min((box.width - pad) / w, (box.height - pad) / h);
  v.style.width = `${Math.max(1, Math.floor(w * scale))}px`;
  v.style.height = `${Math.max(1, Math.floor(h * scale))}px`;
}
new ResizeObserver(() => fit()).observe($('mrStage'));
applyCaps();
