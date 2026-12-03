// ADB controller. Every call is an argv array; inputs are validated by callers AND here.
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { run, childEnv, lineSplitter, killGroup } from './exec.js';
import { LEVEL_RANK, bad, isPackage, isSerial, isTcpTarget } from './validate.js';

export const adb = (args, opts) => run(config.adbBin, args, opts);

// Argument builders (also used by the build pipeline so output streams into the build log).
export const argsInstall = (serial, apk) => ['-s', need(serial), 'install', '-r', apk];
export const argsLaunch = (serial, pkg) => [
  '-s', need(serial), 'shell', 'monkey', '-p', needPkg(pkg), '-c', 'android.intent.category.LAUNCHER', '1',
];
export const argsStop = (serial, pkg) => ['-s', need(serial), 'shell', 'am', 'force-stop', needPkg(pkg)];
export const argsClear = (serial, pkg) => ['-s', need(serial), 'shell', 'pm', 'clear', needPkg(pkg)];

function need(serial) {
  if (!isSerial(serial)) throw bad('Invalid device serial');
  return serial;
}
function needPkg(pkg) {
  if (!isPackage(pkg)) throw bad('Invalid package name');
  return pkg;
}

export async function listDevices() {
  const r = await adb(['devices', '-l'], { timeoutMs: 15_000 });
  if (r.code !== 0) throw new Error((r.stderr || r.error || 'adb devices failed').trim());
  const devices = [];
  for (const line of r.stdout.split('\n').slice(1)) {
    const t = line.trim();
    if (!t || t.startsWith('*')) continue;
    const [serial, state, ...rest] = t.split(/\s+/);
    const kv = Object.fromEntries(rest.filter((x) => x.includes(':')).map((x) => [x.slice(0, x.indexOf(':')), x.slice(x.indexOf(':') + 1)]));
    devices.push({
      serial,
      state,
      model: kv.model || null,
      product: kv.product || null,
      device: kv.device || null,
      transport: serial.includes(':') ? 'tcp' : 'usb',
      transportId: kv.transport_id || null,
    });
  }
  return devices;
}

export async function connect(target) {
  if (!isTcpTarget(target)) throw bad('Target must be <ipv4>:<port>');
  const r = await adb(['connect', target], { timeoutMs: 20_000 });
  const msg = (r.stdout + r.stderr).trim() || r.error || '';
  return { ok: r.code === 0 && /connected to/i.test(msg) && !/failed|cannot|unable/i.test(msg), message: msg };
}

export async function disconnect(target) {
  if (!isTcpTarget(target)) throw bad('Target must be <ipv4>:<port>');
  const r = await adb(['disconnect', target], { timeoutMs: 15_000 });
  return { ok: r.code === 0, message: (r.stdout + r.stderr).trim() || r.error || '' };
}

/** mode: 'reconnect' (disconnect+connect serial) | 'restart-server' (kill-server, start-server). */
export async function restartHelper(mode, serial) {
  if (mode === 'restart-server') {
    await adb(['kill-server'], { timeoutMs: 15_000 });
    const r = await adb(['start-server'], { timeoutMs: 30_000 });
    return { ok: r.code === 0, message: (r.stdout + r.stderr).trim() || 'adb server restarted' };
  }
  if (mode === 'reconnect') {
    if (!isTcpTarget(serial)) throw bad('Reconnect needs a <ipv4>:<port> target');
    await adb(['disconnect', serial], { timeoutMs: 10_000 });
    return connect(serial);
  }
  throw bad('mode must be reconnect or restart-server');
}

export async function deviceAction(action, serial, pkg) {
  const map = { launch: argsLaunch, stop: argsStop, clear: argsClear };
  if (!map[action]) throw bad('Unknown action');
  if (action === 'launch') return launchApp(serial, pkg);
  const r = await adb(map[action](serial, pkg), { timeoutMs: 30_000 });
  const output = (r.stdout + r.stderr).trim() || r.error || '';
  const failed = r.code !== 0 || /Error|Exception|No activities found|Failure/i.test(output);
  // monkey (and some ROMs, e.g. MIUI) print pages of debug lines; show one readable sentence.
  const why = output.split('\n').map((l) => l.trim()).find((l) => /Error|Exception|No activities found|Failure|not found/i.test(l));
  const done = { launch: `Launched ${pkg}`, stop: `Stopped ${pkg}`, clear: `Cleared the data of ${pkg}` }[action];
  const message = failed ? (why || output.split('\n').pop() || `${action} failed`).slice(0, 300) : done;
  return { ok: !failed, message, output: output.slice(-2000) };
}

export async function installApk(serial, apkPath) {
  const r = await adb(argsInstall(serial, apkPath), { timeoutMs: 240_000 });
  const message = (r.stdout + r.stderr).trim() || r.error || '';
  return { ok: r.code === 0 && /Success/.test(message), message };
}

export async function screenshot(serial) {
  const r = await adb(['-s', need(serial), 'exec-out', 'screencap', '-p'], {
    timeoutMs: 25_000, binary: true, maxBytes: 32 * 1024 * 1024,
  });
  const png = r.stdout;
  const isPng = Buffer.isBuffer(png) && png.length > 8 && png.subarray(1, 4).toString() === 'PNG';
  if (r.code !== 0 || !isPng) throw new Error((r.stderr || r.error || 'screencap did not return a PNG').trim());
  return png;
}

export async function clearLogcat(serial) {
  const r = await adb(['-s', need(serial), 'logcat', '-c'], { timeoutMs: 15_000 });
  return { ok: r.code === 0, message: (r.stderr || r.error || '').trim() };
}

const TL = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+([VDIWEFA])\s+(.*?)\s*:\s/;

/**
 * Start a filtered `adb logcat` stream. Filtering happens server-side in JS on parsed lines;
 * tag/keyword text is never passed to adb. Returns { stop }.
 */
export async function startLogcat({ serial, minLevel = 'V', tag = '', q = '', packageName = '' }, onLines, onEnd) {
  need(serial);
  const args = ['-s', serial, 'logcat', '-v', 'threadtime', '-T', '200'];
  let pid = '';
  if (packageName) {
    needPkg(packageName);
    const r = await adb(['-s', serial, 'shell', 'pidof', '-s', packageName], { timeoutMs: 8_000 });
    pid = /^\d+$/.test(r.stdout.trim()) ? r.stdout.trim() : '';
    if (pid) args.push(`--pid=${pid}`);
  }
  const min = LEVEL_RANK[minLevel] ?? 0;
  const tagL = tag.toLowerCase();
  const qL = q.toLowerCase();
  const pkgL = packageName.toLowerCase();

  const child = spawn(config.adbBin, args, { env: childEnv(), shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let batch = [];
  let timer = null;
  const flush = () => {
    timer = null;
    if (batch.length) onLines(batch);
    batch = [];
  };
  let lastLevel = 'I';
  const split = lineSplitter((line) => {
    if (!line) return;
    const m = TL.exec(line);
    const level = m ? (m[1] === 'A' ? 'E' : m[1]) : lastLevel; // continuation lines inherit level
    if (m) lastLevel = level;
    if ((LEVEL_RANK[level] ?? 0) < min) return;
    if (tagL && !(m ? m[2].toLowerCase().includes(tagL) : false)) return;
    if (qL && !line.toLowerCase().includes(qL)) return;
    if (packageName && !pid && !line.toLowerCase().includes(pkgL)) return;
    batch.push({ level, text: line });
    if (!timer) timer = setTimeout(flush, 80);
  });
  child.stdout.on('data', (d) => split.write(d));
  let errText = '';
  child.stderr.on('data', (d) => { errText += d.toString(); });
  child.on('error', (e) => onEnd(e.message));
  child.on('close', (code) => {
    split.end();
    flush();
    onEnd(code === 0 || code === null ? '' : (errText.trim() || `adb logcat exited with ${code}`));
  });
  return { stop: () => killGroup(child, 2000), pid };
}

/** One-shot logcat dump (for agents): last `lines` lines, filtered like the live stream. */
export async function logcatDump(serial, { lines = 300, minLevel = 'V', packageName = '', q = '' } = {}) {
  need(serial);
  const n = Math.min(Math.max(Number(lines) || 300, 10), 5000);
  const args = ['-s', serial, 'logcat', '-d', '-v', 'threadtime', '-t', String(n * 4)];
  if (packageName) {
    needPkg(packageName);
    const r = await adb(['-s', serial, 'shell', 'pidof', '-s', packageName], { timeoutMs: 8_000 });
    const pid = r.stdout.trim();
    if (/^\d+$/.test(pid)) args.push(`--pid=${pid}`);
  }
  const r = await adb(args, { timeoutMs: 20_000 });
  if (r.code !== 0) throw new Error((r.stderr || r.error || 'logcat failed').trim());
  const min = LEVEL_RANK[minLevel] ?? 0;
  const qL = String(q).toLowerCase();
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = TL.exec(line);
    const level = m ? (m[1] === 'A' ? 'E' : m[1]) : null;
    if (level && (LEVEL_RANK[level] ?? 0) < min) continue;
    if (!level && min > 0) continue;
    if (qL && !line.toLowerCase().includes(qL)) continue;
    out.push(line);
  }
  return out.slice(-n).join('\n');
}

const XML_ATTR = /([\w-]+)="([^"]*)"/g;
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#10;/g, '\n').replace(/&amp;/g, '&');

/**
 * Visible UI elements of the current screen (uiautomator dump), compacted for an AI agent: only
 * nodes with text, a description, an id, or that can be clicked/scrolled/edited, with their
 * bounds in screen pixels and the centre to tap.
 */
export async function uiDump(serial, { max = 250 } = {}) {
  const r = await adb(['-s', need(serial), 'exec-out', 'uiautomator', 'dump', '/dev/tty'], { timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024 });
  const xml = r.stdout || '';
  if (!xml.includes('<hierarchy')) throw new Error((r.stderr || xml || r.error || 'uiautomator dump failed').trim().slice(0, 300));
  const nodes = [];
  for (const m of xml.matchAll(/<node\b([^>]*)>?/g)) {
    const a = {};
    for (const [, k, v] of m[1].matchAll(XML_ATTR)) a[k] = unxml(v);
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(a.bounds || '');
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    if (x2 <= x1 || y2 <= y1) continue;
    const flags = ['clickable', 'long-clickable', 'scrollable', 'checkable', 'checked', 'focused', 'selected']
      .filter((f) => a[f] === 'true').concat(a.enabled === 'false' ? ['disabled'] : []);
    const editable = /EditText/.test(a.class || '');
    if (!a.text && !a['content-desc'] && !a['resource-id'] && !flags.length && !editable) continue;
    nodes.push({
      ...(a.text ? { text: a.text.slice(0, 200) } : {}),
      ...(a['content-desc'] ? { desc: a['content-desc'].slice(0, 200) } : {}),
      ...(a['resource-id'] ? { id: a['resource-id'] } : {}),
      class: (a.class || '').split('.').pop(),
      ...(editable ? { editable: true } : {}),
      ...(flags.length ? { flags } : {}),
      bounds: [x1, y1, x2, y2],
      tap: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
    });
    if (nodes.length >= max) break;
  }
  const pkg = /package="([^"]+)"/.exec(xml)?.[1] || null;
  return { package: pkg, count: nodes.length, truncated: nodes.length >= max, nodes };
}

/** Model, Android version, screen size/density/rotation and the app in the foreground. */
export async function deviceInfo(serial) {
  const s = need(serial);
  const sh = (cmd) => adb(['-s', s, 'shell', cmd], { timeoutMs: 10_000 }).then((r) => r.stdout.trim());
  const [model, release, sdk, size, density, rot, top] = await Promise.all([
    sh('getprop ro.product.model'), sh('getprop ro.build.version.release'), sh('getprop ro.build.version.sdk'),
    sh('wm size'), sh('wm density'),
    sh("dumpsys input | grep -m1 -E 'SurfaceOrientation|orientation='"),
    sh("dumpsys activity activities | grep -m1 -E 'mResumedActivity|topResumedActivity'"),
  ]);
  const m = /Override size:\s*(\d+)x(\d+)/.exec(size) || /Physical size:\s*(\d+)x(\d+)/.exec(size);
  const r = /SurfaceOrientation:\s*(\d)/.exec(rot) || /orientation=(?:ROTATION_)?(\d+)/.exec(rot);
  const rotation = r ? (Number(r[1]) >= 90 ? Math.round(Number(r[1]) / 90) % 4 : Number(r[1]) % 4) : 0;
  const w = m ? Number(m[1]) : null;
  const h = m ? Number(m[2]) : null;
  const act = /([a-zA-Z][\w.]*)\/([\w.$]+)/.exec(top);
  return {
    serial: s, model: model || null, android: release || null, sdk: Number(sdk) || null,
    screen: w && h ? { width: rotation % 2 ? h : w, height: rotation % 2 ? w : h, naturalWidth: w, naturalHeight: h, rotation, density: Number(/(\d+)\s*$/.exec(density)?.[1]) || null } : null,
    foreground: act ? { package: act[1], activity: act[2].startsWith('.') ? act[1] + act[2] : act[2] } : null,
  };
}

/**
 * Launch an app the way the home screen does, without monkey: find the installed package (also a
 * debug variant such as <id>.debug), resolve its MAIN/LAUNCHER activity and `am start` it.
 * Returns { ok, message, package, activity, output }.
 */
export async function launchApp(serial, pkg) {
  const s = need(serial);
  needPkg(pkg);
  const sh = (...a) => adb(['-s', s, 'shell', ...a], { timeoutMs: 20_000 });
  const listed = (await sh('pm', 'list', 'packages', pkg)).stdout.split('\n').map((l) => l.trim().replace(/^package:/, '')).filter(Boolean);
  const target = listed.includes(pkg) ? pkg : listed.find((p) => p.startsWith(`${pkg}.`)) || null;
  if (!target) {
    return { ok: false, package: pkg, message: `${pkg} is not installed on the phone. Install it first (Install latest / device_action install).`, output: listed.join('\n') };
  }
  const res = await sh('cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', target);
  const comp = res.stdout.split('\n').map((l) => l.trim()).reverse().find((l) => /^[\w.]+\/[\w.$]+$/.test(l));
  if (!comp) {
    if (/Unknown command|not found|Error/i.test(res.stdout + res.stderr) && !/No activity found/i.test(res.stdout)) {
      const r = await adb(argsLaunch(s, target), { timeoutMs: 30_000 }); // Android < 7: no resolve-activity
      const out = (r.stdout + r.stderr).trim();
      const ok = r.code === 0 && !/No activities found|aborted|Error/i.test(out);
      return { ok, package: target, message: ok ? `Launched ${target}` : `${target} has no launcher activity`, output: out.slice(-2000) };
    }
    return { ok: false, package: target, message: `${target} has no launcher activity: AndroidManifest.xml needs an activity with intent-filter MAIN + LAUNCHER (and android:exported="true").`, output: (res.stdout + res.stderr).trim().slice(-2000) };
  }
  const st = await sh('am', 'start', '-n', comp);
  const out = (st.stdout + st.stderr).trim();
  const ok = st.code === 0 && !/Error|Exception|does not exist|not exported/i.test(out);
  const why = out.split('\n').find((l) => /Error|Exception|does not exist|not exported/i.test(l));
  return { ok, package: target, activity: comp, message: ok ? `Launched ${comp}` : (why || out || 'am start failed').slice(0, 300), output: out.slice(-2000) };
}
