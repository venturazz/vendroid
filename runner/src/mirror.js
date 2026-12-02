// Live display ("Running Devices"): streams the phone screen as raw H.264 (Annex-B) from
// `adb exec-out screenrecord` to one browser per device, which decodes it with WebCodecs, and
// injects taps / swipes / keys / text through one persistent `adb shell`. No device-side install.
//
// Performance rules:
// - nothing runs unless a viewer is connected; the viewer stops the stream when its tab is hidden;
// - the stream pauses while an APK is installed to the same phone (they share the phone's uplink);
// - if the browser cannot keep up (data piles up in the response), the encoder is stopped until
//   the backlog drains and restarted one quality step lower, so delay never grows without bound.
// Every argument is built from validated numbers or fixed strings; nothing from the user reaches a
// shell unescaped (text input is limited to a safe character set and single-quoted).
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { childEnv, run } from './exec.js';
import { bus } from './events.js';
import { HttpError, bad, isSerial } from './validate.js';

export const QUALITIES = {
  eco: { label: 'Super Hemat', width: 360, bitrate: 400_000 },
  low: { label: 'Hemat', width: 540, bitrate: 1_000_000 },
  normal: { label: 'Normal', width: 720, bitrate: 1_500_000 },
  high: { label: 'Tinggi', width: 720, bitrate: 3_000_000 },
};
const ORDER = ['high', 'normal', 'low', 'eco'];
const KEYS = { back: 4, home: 3, recents: 187, power: 26, volup: 24, voldown: 25, menu: 82, enter: 66, del: 67, tab: 61, wake: 224 };
const TEXT_OK = /^[A-Za-z0-9 .,@:/+\-=?!#_]{1,200}$/;
const TIME_LIMIT = 180; // screenrecord's maximum; the encoder is restarted seamlessly
const START_CODE = Buffer.from([0, 0, 0, 1]);

const sessions = new Map(); // serial -> session
const adbArgs = (serial, ...a) => ['-s', serial, ...a];
const even16 = (n) => Math.max(16, Math.round(n / 16) * 16);

export const enabled = () => config.liveDisplay;

async function displayInfo(serial) {
  const size = await run(config.adbBin, adbArgs(serial, 'shell', 'wm', 'size'), { timeoutMs: 8000 });
  const m = /Override size:\s*(\d+)x(\d+)/.exec(size.stdout) || /Physical size:\s*(\d+)x(\d+)/.exec(size.stdout);
  const rot = await orientation(serial);
  return { w: m ? Number(m[1]) : 1080, h: m ? Number(m[2]) : 1920, rotation: rot ?? 0 };
}
async function orientation(serial) {
  // fixed command, filtered on the phone so only one short line crosses the (slow) link
  const r = await run(config.adbBin, adbArgs(serial, 'shell', "dumpsys input | grep -m1 -E 'SurfaceOrientation|orientation='"), { timeoutMs: 6000 });
  const m = /SurfaceOrientation:\s*(\d)/.exec(r.stdout) || /orientation=(?:ROTATION_)?(\d+)/.exec(r.stdout);
  if (!m) return null;
  const v = Number(m[1]);
  return v >= 90 ? Math.round(v / 90) % 4 : v % 4;
}

function encodeSize(s) {
  const q = QUALITIES[s.quality];
  const portraitW = Math.min(q.width - s.shrink * 180, s.display.w);
  const w = even16(Math.max(360, portraitW));
  const h = even16((w * s.display.h) / s.display.w);
  return s.display.rotation % 2 ? { w: h, h: w } : { w, h };
}

export function status(serial) {
  const s = sessions.get(serial);
  if (!s) return { active: false, enabled: enabled() };
  const secs = Math.max(1, (Date.now() - s.windowStart) / 1000);
  return {
    active: !!s.res, enabled: enabled(), quality: s.quality, requested: s.requested, autoLowered: s.quality !== s.requested,
    size: s.size, display: s.display, kbps: Math.round((s.windowBytes * 8) / secs / 1000),
    paused: s.paused || null, error: s.error, inputError: s.inputError, restarts: s.restarts,
  };
}

/** Attach a viewer (HTTP response) for this device. Replaces an earlier viewer of the same phone. */
export async function attach(serial, quality, req, res) {
  if (!enabled()) throw new HttpError(404, 'Live display is disabled on this runner (LIVE_DISPLAY=off)');
  if (!isSerial(serial)) throw bad('Invalid device serial');
  if (!QUALITIES[quality]) throw bad(`quality must be one of ${Object.keys(QUALITIES).join(', ')}`);
  let s = sessions.get(serial);
  if (s?.res) { try { s.res.end(); } catch { /* gone */ } detach(s, 'replaced'); }
  if (!s) s = newSession(serial, quality);
  clearTimeout(s.idleTimer);
  s.quality = quality;
  s.requested = quality;
  s.error = null;
  s.display = await displayInfo(serial);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'identity', // keeps proxy compression (Traefik/Coolify gzip) from buffering the stream
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });
  req.socket.setNoDelay(true);
  req.socket.setTimeout(0);
  res.flushHeaders?.();
  s.res = res;
  res.on('drain', () => { if (s.congested) { s.congested = false; lower(s, 'browser could not keep up'); } });
  res.on('close', () => { if (s.res === res) detach(s, 'viewer closed'); });
  s.rotTimer = setInterval(() => checkRotation(s), 3000);
  s.rotTimer.unref?.();
  startEncoder(s);
}

function newSession(serial, quality = 'normal') {
  const s = { serial, quality, requested: quality, shrink: 0, enc: null, shell: null, res: null, error: null, inputError: null, restarts: 0, paused: null, windowBytes: 0, windowStart: Date.now(), fails: [], display: { w: 1080, h: 1920, rotation: 0 } };
  sessions.set(serial, s);
  return s;
}

function detach(s, why) {
  s.res = null;
  clearInterval(s.rotTimer);
  stopEncoder(s);
  void why;
  // keep the input shell a little while (a reload re-attaches quickly), then close everything
  clearTimeout(s.idleTimer);
  s.idleTimer = setTimeout(() => { if (!s.res) { closeShell(s); sessions.delete(s.serial); } }, 30_000);
  s.idleTimer.unref?.();
}

function stopEncoder(s) {
  const p = s.enc;
  s.enc = null;
  if (p) { try { p.kill('SIGTERM'); } catch { /* gone */ } }
}

function startEncoder(s) {
  if (!s.res || s.enc || s.paused) return;
  clearTimeout(s.restartTimer);
  s.size = encodeSize(s);
  const q = QUALITIES[s.quality];
  const p = spawn(config.adbBin, adbArgs(s.serial, 'exec-out', 'screenrecord', '--output-format=h264',
    '--size', `${s.size.w}x${s.size.h}`, '--bit-rate', String(q.bitrate), '--time-limit', String(TIME_LIMIT), '-'), {
    env: childEnv(), shell: false, stdio: ['ignore', 'pipe', 'pipe'],
  });
  s.enc = p;
  const startedAt = Date.now();
  let head = Buffer.alloc(0); // until the first start code: may be an error message instead of video
  let streaming = false;
  let errText = '';
  p.stderr.on('data', (d) => { errText = (errText + d).slice(-500); });
  p.stdout.on('data', (chunk) => {
    if (s.enc !== p || !s.res) return;
    if (!streaming) {
      head = Buffer.concat([head, chunk]);
      const i = head.indexOf(START_CODE);
      if (i < 0) { if (head.length > 4096) streaming = true; else return; }
      chunk = i >= 0 ? head.subarray(i) : head;
      if (i > 0) errText = (errText + head.subarray(0, i).toString('utf8')).slice(-500);
      streaming = true;
    }
    s.windowBytes += chunk.length;
    if (Date.now() - s.windowStart > 5000) { s.windowStart = Date.now() - 1000; s.windowBytes = Math.round(s.windowBytes / 5); }
    const ok = s.res.write(chunk);
    // More than ~1.5 s of video waiting for the browser: stop producing, drain, restart lower.
    if (!ok && s.res.writableLength > (q.bitrate / 8) * 1.5 && !s.congested) {
      s.congested = true;
      stopEncoder(s);
    }
  });
  p.on('error', (e) => { errText = e.message; });
  p.on('close', (code) => {
    if (s.enc === p) s.enc = null;
    if (!s.res || s.paused || s.congested) return;
    const text = (errText + (streaming ? '' : head.toString('utf8'))).trim();
    const short = Date.now() - startedAt < 4000;
    if (short && !streaming) {
      // e.g. "Encoder failed (err=-38)": the size is too large for this phone's encoder
      if (/encoder|err=|unable|invalid/i.test(text) && s.shrink < 2) { s.shrink++; s.restarts++; return void setTimeout(() => startEncoder(s), 300); }
      s.fails = s.fails.filter((t) => Date.now() - t < 30_000).concat(Date.now());
      if (s.fails.length >= 3) {
        s.error = text || `screenrecord exited with ${code}`;
        try { s.res.end(); } catch { /* gone */ }
        return;
      }
    }
    s.restarts++;
    s.restartTimer = setTimeout(() => startEncoder(s), 150); // time limit reached or a hiccup: continue
  });
}

function lower(s, why) {
  const i = ORDER.indexOf(s.quality);
  if (i < ORDER.length - 1) s.quality = ORDER[i + 1];
  else if (s.shrink < 2) s.shrink++;
  s.lastLowered = { at: new Date().toISOString(), why };
  startEncoder(s);
}

/** Restart the encoder now: the next frame is a key frame (used after a decode error). */
export function keyframe(serial) {
  const s = sessions.get(serial);
  if (!s?.res) return false;
  stopEncoder(s);
  setTimeout(() => startEncoder(s), 100);
  return true;
}

export function setQuality(serial, quality) {
  if (!QUALITIES[quality]) throw bad('Unknown quality');
  const s = sessions.get(serial);
  if (!s?.res) return false;
  s.quality = quality;
  s.requested = quality;
  s.shrink = 0;
  keyframe(serial);
  return true;
}

async function checkRotation(s) {
  if (!s.res || s.paused || s.checking) return;
  s.checking = true;
  try {
    const r = await orientation(s.serial);
    if (r !== null && r !== s.display.rotation) {
      s.display.rotation = r;
      keyframe(s.serial); // restart with width/height swapped
    }
  } finally { s.checking = false; }
}

// ---- input
function ensureShell(s) {
  if (s.shell && !s.shell.killed && s.shell.exitCode === null) return s.shell;
  const sh = spawn(config.adbBin, adbArgs(s.serial, 'shell'), { env: childEnv(), shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  const watch = (d) => {
    const t = String(d);
    if (/INJECT_EVENTS|SecurityException|permission/i.test(t)) {
      s.inputError = 'The phone refused the input. On Xiaomi/Redmi/POCO: Developer options → turn on "USB debugging (Security settings)", then reconnect.';
    }
  };
  sh.stdout.on('data', watch);
  sh.stderr.on('data', watch);
  sh.on('error', () => {});
  sh.stdin.on('error', () => {});
  s.shell = sh;
  return sh;
}
function closeShell(s) {
  if (s.shell) { try { s.shell.stdin.end('exit\n'); s.shell.kill(); } catch { /* gone */ } }
  s.shell = null;
}

const num01 = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw bad(`${name} must be between 0 and 1`);
  return n;
};

/** body: {type:'tap',x,y} | {type:'swipe',x1,y1,x2,y2,ms} | {type:'key',key} | {type:'text',text}. x/y are 0..1 of the screen. */
export async function input(serial, body, { agent = false } = {}) {
  if (!enabled() && !agent) throw new HttpError(404, 'Live display is disabled');
  if (!isSerial(serial)) throw bad('Invalid device serial');
  let s = sessions.get(serial);
  if (!s) { // screenshot mode: control without a video stream
    s = newSession(serial);
    s.display = await displayInfo(serial);
  }
  if (!s.res) { // keep the shell for 2 min after the last input, then close it
    clearTimeout(s.idleTimer);
    s.idleTimer = setTimeout(() => { if (!s.res) { closeShell(s); sessions.delete(s.serial); } }, 120_000);
    s.idleTimer.unref?.();
  }
  const rot = s.display.rotation % 2;
  const W = rot ? s.display.h : s.display.w;
  const H = rot ? s.display.w : s.display.h;
  const px = (v, max, name) => Math.min(max - 1, Math.round(num01(v, name) * max));
  let cmd;
  if (body.type === 'tap') cmd = `input tap ${px(body.x, W, 'x')} ${px(body.y, H, 'y')}`;
  else if (body.type === 'swipe') {
    const ms = Math.round(Number(body.ms));
    if (!Number.isInteger(ms) || ms < 1 || ms > 5000) throw bad('ms must be 1-5000');
    cmd = `input swipe ${px(body.x1, W, 'x1')} ${px(body.y1, H, 'y1')} ${px(body.x2, W, 'x2')} ${px(body.y2, H, 'y2')} ${ms}`;
  } else if (body.type === 'key') {
    const code = KEYS[body.key];
    if (!code) throw bad(`key must be one of ${Object.keys(KEYS).join(', ')}`);
    cmd = `input keyevent ${code}`;
  } else if (body.type === 'text') {
    if (typeof body.text !== 'string' || !TEXT_OK.test(body.text)) throw bad('text: 1-200 characters, letters, digits, spaces and . , @ : / + - = ? ! # _ only');
    cmd = `input text '${body.text.replace(/ /g, '%s')}'`;
  } else throw bad('type must be tap, swipe, key or text');
  const sh = ensureShell(s);
  if (sh.stdin.writableLength > 4096) throw new HttpError(429, 'The phone is not keeping up with input');
  sh.stdin.write(`${cmd}\n`);
  return { ok: true };
}

/** Same as input() but with screen pixels (current orientation), as an agent reads them from ui_dump. */
export async function inputPx(serial, body) {
  if (!isSerial(serial)) throw bad('Invalid device serial');
  let s = sessions.get(serial);
  if (!s) { s = newSession(serial); s.display = await displayInfo(serial); }
  else if (!s.res) { const r = await orientation(serial); if (r !== null) s.display.rotation = r; }
  const rot = s.display.rotation % 2;
  const W = rot ? s.display.h : s.display.w;
  const H = rot ? s.display.w : s.display.h;
  const fx = (v, max, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n >= max) throw bad(`${name} must be a pixel between 0 and ${max - 1} (screen is ${W}x${H})`);
    return n / max;
  };
  const b = { type: body.type };
  if (body.type === 'tap' || body.type === 'long_press') { b.x = fx(body.x, W, 'x'); b.y = fx(body.y, H, 'y'); }
  if (body.type === 'long_press') Object.assign(b, { type: 'swipe', x1: b.x, y1: b.y, x2: b.x, y2: b.y, ms: Math.round(Number(body.ms) || 800) });
  if (body.type === 'swipe') Object.assign(b, { x1: fx(body.x1, W, 'x1'), y1: fx(body.y1, H, 'y1'), x2: fx(body.x2, W, 'x2'), y2: fx(body.y2, H, 'y2'), ms: Math.round(Number(body.ms) || 300) });
  if (body.type === 'key') b.key = body.key;
  if (body.type === 'text') b.text = body.text;
  await input(serial, b, { agent: true });
  return { ok: true, screen: { width: W, height: H } };
}
export const KEY_NAMES = () => Object.keys(KEYS);

export function stop(serial) {
  const s = sessions.get(serial);
  if (!s) return false;
  if (s.res) { try { s.res.end(); } catch { /* gone */ } detach(s, 'stopped'); }
  return true;
}

// Pause while an APK is installed to the phone being shown (both need the phone's uplink).
bus.on('build', (b) => {
  const s = b.deviceSerial && sessions.get(b.deviceSerial);
  if (!s) return;
  if (b.state === 'installing') { s.paused = 'installing the app'; stopEncoder(s); }
  else if (s.paused === 'installing the app') { s.paused = null; startEncoder(s); }
});

export function shutdownAll() {
  for (const s of sessions.values()) { stopEncoder(s); closeShell(s); }
}
