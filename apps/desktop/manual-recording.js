/**
 * Manual recording: the user records their own screen, any app, and Castfy
 * turns it into a recording like the agent's, so everything after (the
 * timeline, auto-zoom, blur, the agent's edits, export) works the same.
 *
 * - The screen comes from desktopCapturer, recorded with MediaRecorder in a
 *   small floating bar window (recorder-bar.html), which also holds the
 *   timer, Pause and Stop. The bar is kept out of the capture where the
 *   system allows it (setContentProtection), and its own clicks are dropped.
 * - Clicks and typing come from a global input hook (uiohook-napi). Only the
 *   fact that keys were typed is kept, never which ones; shortcuts keep their
 *   keys, for key captions. Positions are read with Electron's
 *   getCursorScreenPoint, in the same logical pixels on every platform.
 * - At Stop, the stretches with no input are cut (the waiting), the rest is
 *   joined into demo.mp4, and segments.json and steps.json are written the
 *   way castfy0's segment recorder writes them: auto-zoom reads the clicks
 *   from segments.json, typing zooms closer, as for an agent's recording.
 *
 * On macOS, when the native recorder is there (native/mac-recorder, built into
 * the app), it records instead of Chromium: it leaves every Castfy window out
 * of the capture, which content protection no longer does on macOS 15 and
 * later. If it cannot start, Chromium records, as on the other systems.
 *
 * The raw capture is kept (screen-raw.webm, or .mp4 from the native
 * recorder), so a cut can be undone later.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** The capture as recorded, before anything is cut. */
export const RAW_FILE = 'screen-raw.webm';
/** The same, from the native macOS recorder. */
const NATIVE_RAW_FILE = 'screen-raw.mp4';
/** How long the native recorder may take to show its first frame. */
const NATIVE_START_MS = 10_000;
/** Widest native capture, in pixels: beyond 4K only makes the files bigger. */
const NATIVE_MAX_WIDTH = 3840;
/** No input for this long is waiting, and cut. */
const IDLE_MS = 3000;
/** Kept before the first input after a cut, and after the last before one. */
const LEAD_MS = 700;
const TAIL_MS = 1000;
/** Keys this close together are one stretch of typing. */
const TYPING_GAP_MS = 1200;
/** Clicks this close together at the same place are one (a double click). */
const DOUBLE_CLICK_MS = 450;
/** Mouse moves are logged at most this often. */
const MOVE_EVERY_MS = 100;
/** A move counts as activity (it keeps the moment) when it goes this far, px. */
const MOVE_ACTIVE_PX = 24;
const FPS = 30;
/** The pill while recording, and the countdown before it; with room for the shadow. */
const BAR = { width: 340, height: 84 };
const COUNTDOWN = { width: 208, height: 208 };

/** Modifier keycodes (uiohook), which alone are not typing. */
const MODIFIER_NAMES = new Set(['Shift', 'ShiftRight', 'Ctrl', 'CtrlRight', 'Alt', 'AltRight', 'Meta', 'MetaRight']);

/**
 * @param deps.electron   { app, BrowserWindow, desktopCapturer, ipcMain, screen, systemPreferences, globalShortcut }
 * @param deps.dirname    the app's folder (recorder-bar.html is there)
 * @param deps.libraryRoot  () => the recordings folder
 * @param deps.mcpEntry   () => castfy0's entry, whose ffmpeg is used
 * @param deps.projects   the ProjectStore
 * @param deps.getWin     () => the main window
 * @param deps.send       (channel, payload) => void, to the studio
 * @param deps.isBusy     () => an agent run is going
 * @param deps.blocked    () => Promise<null | { ok: false, error, ... }>, the plan check
 * @param deps.analytics
 */
export function registerManualRecording(deps) {
  const { app, BrowserWindow, desktopCapturer, ipcMain, screen, systemPreferences, globalShortcut } = deps.electron;
  /** The recording going on, or null. */
  let current = null;

  const state = (payload) => deps.send('manual:state', payload);

  /** The picker's overlays, one per display, while it is open. */
  let picking = null;

  /**
   * Opens the screen picker: Castfy steps aside and each display gets an
   * overlay with "Record this screen". Choosing one starts the countdown.
   */
  ipcMain.handle('manual:pick', async (_e, input) => {
    if (current) return { ok: false, error: 'A screen recording is already going.' };
    if (deps.isBusy()) return { ok: false, error: 'A demo is already being recorded.' };
    const blocked = await deps.blocked();
    if (blocked) return blocked;
    if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'denied') {
      return {
        ok: false,
        error:
          'Castfy needs Screen Recording permission: System Settings, Privacy & Security, Screen Recording. Then restart Castfy.',
      };
    }
    closePicker();
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    if (sources.length === 0) return { ok: false, error: 'Castfy could not find a screen to record.' };
    const displays = screen.getAllDisplays();
    const inputLog =
      process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false);
    const pointer = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    picking = { projectId: input?.projectId ?? null, windows: [] };
    deps.getWin()?.minimize();
    sources.forEach((source, i) => {
      const display =
        displays.find((d) => String(d.id) === String(source.display_id)) ?? displays[i] ?? screen.getPrimaryDisplay();
      const overlay = new BrowserWindow({
        ...display.bounds,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
          preload: path.join(deps.dirname, 'recorder-picker-preload.cjs'),
          contextIsolation: true,
          sandbox: false,
        },
      });
      overlay.setAlwaysOnTop(true, 'screen-saver');
      overlay.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
      const focused = display.id === pointer.id;
      overlay.once('ready-to-show', () => {
        overlay.show();
        if (focused) overlay.focus();
      });
      overlay.on('closed', () => {
        // Closed some other way (a window manager): treated as Cancel.
        if (picking?.windows.includes(overlay)) cancelPick();
      });
      overlay.loadFile(path.join(deps.dirname, 'recorder-picker.html'), {
        query: {
          source: source.id,
          name: display.label || (sources.length > 1 ? source.name || `Display ${i + 1}` : 'Your screen'),
          width: String(display.size.width),
          height: String(display.size.height),
          inputLog: inputLog ? '1' : '0',
          focused: focused ? '1' : '0',
          count: String(sources.length),
        },
      });
      picking.windows.push(overlay);
    });
    return { ok: true };
  });

  function closePicker() {
    const open = picking;
    picking = null;
    for (const w of open?.windows ?? []) if (!w.isDestroyed()) w.destroy();
    return open;
  }

  function cancelPick() {
    const open = closePicker();
    const win = deps.getWin();
    if (win?.isMinimized()) win.restore();
    win?.focus?.();
    if (open) state({ status: 'cancelled', projectId: open.projectId });
  }

  ipcMain.on('picker:cancel', () => cancelPick());
  ipcMain.on('picker:pick', async (_e, sourceId) => {
    const open = closePicker();
    if (!open) return;
    const result = await startRecording({ sourceId, projectId: open.projectId });
    if (!result.ok) {
      const win = deps.getWin();
      if (win?.isMinimized()) win.restore();
      state({ status: 'error', error: result.error, projectId: open.projectId });
    }
  });

  async function startRecording(input) {
    if (current) return { ok: false, error: 'A screen recording is already going.' };
    if (deps.isBusy()) return { ok: false, error: 'A demo is already being recorded.' };
    const blocked = await deps.blocked();
    if (blocked) return blocked;

    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find((s) => s.id === input?.sourceId) ?? sources[0];
    if (!source) return { ok: false, error: 'Castfy could not find a screen to record.' };
    const displays = screen.getAllDisplays();
    const display =
      displays.find((d) => String(d.id) === String(source.display_id)) ?? screen.getPrimaryDisplay();

    // The click log needs Accessibility on macOS; without it, record anyway.
    let inputLog = true;
    if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
      systemPreferences.isTrustedAccessibilityClient(true);
      inputLog = false;
    }

    const id = randomBytes(4).toString('hex');
    const dir = path.join(deps.libraryRoot(), id);
    await fs.mkdir(path.join(dir, 'assets'), { recursive: true });

    const bar = new BrowserWindow({
      ...barBounds(display, 'countdown'),
      frame: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // The glass draws its own shadow.
      hasShadow: false,
      transparent: true,
      backgroundColor: '#00000000',
      show: false,
      webPreferences: {
        preload: path.join(deps.dirname, 'recorder-bar-preload.cjs'),
        contextIsolation: true,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    bar.setAlwaysOnTop(true, 'screen-saver');
    // Kept out of the capture where the system allows it (Windows, macOS
    // before 15). Where it does not, the bar is covered afterwards (barCover).
    bar.setContentProtection(true);

    const native = nativeRecorderPath() != null;
    current = {
      id,
      dir,
      projectId: input?.projectId ?? null,
      bar,
      display,
      inputLog,
      /** The native recorder records (macOS); else Chromium, into file. */
      native,
      rawFile: native ? NATIVE_RAW_FILE : RAW_FILE,
      helper: null,
      file: native ? null : createWriteStream(path.join(dir, RAW_FILE)),
      writes: Promise.resolve(),
      startEpoch: null,
      stopEpoch: null,
      pauses: [],
      pausedAt: null,
      clicks: [],
      keys: [],
      moves: [],
      lastMove: null,
      hook: null,
      stopping: false,
      /** Where the bar was, from when it shows: [{ t, x, y, width, height }]. */
      barSpots: [],
      barShown: false,
      captureSize: null,
    };
    const rec = current;
    // Dragged: logged as it moves.
    bar.on('move', () => logBar(rec));

    bar.once('ready-to-show', () => bar.showInactive());
    bar.on('closed', () => {
      if (current === rec && !rec.stopping) finish(rec, { cancelled: true });
    });
    await bar.loadFile(path.join(deps.dirname, 'recorder-bar.html'), {
      query: {
        source: source.id,
        width: String(Math.round(display.size.width * display.scaleFactor)),
        height: String(Math.round(display.size.height * display.scaleFactor)),
        shortcut: process.platform === 'darwin' ? '⌘⌥S' : 'Ctrl+Alt+S',
        native: native ? '1' : '0',
      },
    });
    try {
      globalShortcut.register('CommandOrControl+Alt+S', () => rec.bar?.webContents.send('bar:stop'));
    } catch {
      // Taken by another app: the bar's Stop still works.
    }
    deps.getWin()?.minimize();
    deps.analytics?.capture('manual_recording_started', { input_log: inputLog });
    state({ status: 'countdown', projectId: rec.projectId });
    return { ok: true, sessionId: id };
  }

  ipcMain.on('bar:mode', (_e, mode) => {
    const rec = current;
    if (!(rec?.bar && !rec.bar.isDestroyed())) return;
    if (mode === 'hidden') {
      rec.bar.hide();
      rec.barShown = false;
      return;
    }
    rec.bar.setBounds(barBounds(rec.display, mode));
    if (!rec.bar.isVisible()) rec.bar.showInactive();
    if (mode === 'pill') {
      rec.barShown = true;
      logBar(rec);
    }
  });

  /** Where the bar is from now on, in case the system records it (barCover). */
  function logBar(rec) {
    if (!(rec.barShown && rec.startEpoch != null && rec.bar && !rec.bar.isDestroyed())) return;
    rec.barSpots.push({ t: Date.now(), ...rec.bar.getBounds() });
  }

  // Restart: the take so far is thrown away and a new one counted down.
  ipcMain.handle('bar:restart', async () => {
    const rec = current;
    if (!rec || rec.stopping) return false;
    rec.hook?.stop();
    rec.hook = null;
    if (rec.helper) {
      rec.helper.kill();
      rec.helper = null;
      await fs.rm(path.join(rec.dir, rec.rawFile), { force: true }).catch(() => {});
    }
    if (rec.file) {
      await rec.writes;
      await new Promise((resolve) => rec.file.end(resolve));
      rec.file = createWriteStream(path.join(rec.dir, RAW_FILE));
    }
    rec.writes = Promise.resolve();
    Object.assign(rec, {
      startEpoch: null,
      stopEpoch: null,
      pauses: [],
      pausedAt: null,
      clicks: [],
      keys: [],
      moves: [],
      lastMove: null,
      barSpots: [],
      barShown: false,
    });
    state({ status: 'countdown', projectId: rec.projectId });
    return true;
  });

  ipcMain.handle('manual:stop', () => {
    current?.bar?.webContents.send('bar:stop');
    return Boolean(current);
  });

  // From the bar.
  ipcMain.on('bar:started', (_e, epoch, size) => {
    if (!current) return;
    current.startEpoch = epoch;
    if (size?.width && size?.height) current.captureSize = { width: size.width, height: size.height };
    if (current.inputLog) startHook(current);
    state({ status: 'recording', projectId: current.projectId });
  });
  ipcMain.on('bar:paused', (_e, epoch) => {
    current?.helper?.send('pause');
    if (current && current.pausedAt == null) current.pausedAt = epoch;
  });
  ipcMain.on('bar:resumed', (_e, epoch) => {
    current?.helper?.send('resume');
    if (current?.pausedAt != null) {
      current.pauses.push({ from: current.pausedAt, to: epoch });
      current.pausedAt = null;
    }
  });
  // The native recorder, after the countdown. When it cannot start, Chromium
  // records instead ({ ok: false, fallback: true }).
  ipcMain.handle('bar:native-start', async () => {
    const rec = current;
    if (!rec?.native || rec.stopping) return { ok: false };
    try {
      const size = nativeSize(rec.display);
      const helper = await startNative(rec, size);
      if (current !== rec || rec.stopping) {
        helper.kill();
        return { ok: false };
      }
      rec.helper = helper;
      rec.startEpoch = helper.epoch;
      rec.captureSize = size;
      helper.exited.then((result) => {
        // Died while recording: the file cannot be finished.
        if (rec.helper === helper && !rec.stopping) {
          finish(rec, { cancelled: true, error: `Castfy's screen recorder stopped: ${result.message}` });
        }
      });
      if (rec.inputLog) startHook(rec);
      state({ status: 'recording', projectId: rec.projectId });
      return { ok: true, epoch: helper.epoch };
    } catch (err) {
      console.warn('[manual] native recorder did not start, using Chromium:', err?.message ?? err);
      rec.native = false;
      rec.rawFile = RAW_FILE;
      rec.file = createWriteStream(path.join(rec.dir, RAW_FILE));
      rec.writes = Promise.resolve();
      return { ok: false, fallback: true };
    }
  });

  ipcMain.on('bar:chunk', (_e, buffer) => {
    const rec = current;
    if (!rec?.file) return;
    const data = Buffer.from(buffer);
    rec.writes = rec.writes.then(
      () => new Promise((resolve) => rec.file.write(data, () => resolve()))
    );
  });
  ipcMain.on('bar:stopped', (_e, epoch) => {
    if (!current || current.stopping) return;
    current.stopEpoch = epoch;
    finish(current, { cancelled: false });
  });
  ipcMain.on('bar:cancel', () => {
    if (current && !current.stopping) finish(current, { cancelled: true });
  });
  ipcMain.on('bar:failed', (_e, message) => {
    if (current && !current.stopping) finish(current, { cancelled: true, error: message });
  });

  /** The countdown in the middle of the screen; the pill at the bottom. */
  function barBounds(display, mode) {
    const area = display.workArea;
    const size = mode === 'pill' ? BAR : COUNTDOWN;
    return {
      width: size.width,
      height: size.height,
      x: Math.round(area.x + (area.width - size.width) / 2),
      y:
        mode === 'pill'
          ? Math.round(area.y + area.height - size.height - 16)
          : Math.round(area.y + (area.height - size.height) / 2),
    };
  }

  async function startHook(rec) {
    let uIOhook;
    try {
      ({ uIOhook } = await import('uiohook-napi'));
    } catch {
      rec.inputLog = false;
      return;
    }
    const insideBar = (p) => {
      const b = rec.bar && !rec.bar.isDestroyed() ? rec.bar.getBounds() : null;
      return b && p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
    };
    const onDown = () => {
      if (rec.pausedAt != null) return;
      const p = screen.getCursorScreenPoint();
      if (insideBar(p)) return;
      rec.clicks.push({ t: Date.now(), x: p.x, y: p.y });
    };
    const onMove = () => {
      if (rec.pausedAt != null) return;
      const now = Date.now();
      if (rec.lastMove && now - rec.lastMove.t < MOVE_EVERY_MS) return;
      const p = screen.getCursorScreenPoint();
      const far = !rec.lastMove || Math.hypot(p.x - rec.lastMove.x, p.y - rec.lastMove.y) >= MOVE_ACTIVE_PX;
      rec.lastMove = { t: now, x: p.x, y: p.y };
      if (far) rec.moves.push(rec.lastMove);
    };
    const onKey = (e) => {
      if (rec.pausedAt != null) return;
      const name = keyName(e.keycode);
      if (MODIFIER_NAMES.has(name)) return;
      const shortcut = e.ctrlKey || e.metaKey || e.altKey;
      rec.keys.push({
        t: Date.now(),
        // Only shortcuts keep their keys; typed text is never kept.
        ...(shortcut ? { combo: comboName(e, name) } : {}),
      });
    };
    uIOhook.on('mousedown', onDown);
    uIOhook.on('mousemove', onMove);
    uIOhook.on('keydown', onKey);
    try {
      uIOhook.start();
    } catch {
      rec.inputLog = false;
      return;
    }
    rec.hook = {
      stop: () => {
        uIOhook.off('mousedown', onDown);
        uIOhook.off('mousemove', onMove);
        uIOhook.off('keydown', onKey);
        try {
          uIOhook.stop();
        } catch {
          // Already stopped.
        }
      },
    };
    keyNames = await import('uiohook-napi').then((m) => invert(m.UiohookKey)).catch(() => new Map());
  }

  async function finish(rec, { cancelled, error = null }) {
    rec.stopping = true;
    rec.hook?.stop();
    try {
      globalShortcut.unregister('CommandOrControl+Alt+S');
    } catch {
      // Never registered.
    }
    if (rec.helper) {
      const helper = rec.helper;
      if (cancelled) helper.kill();
      else {
        const result = await helper.stop();
        if (!result.ok && !error) error = `Castfy's screen recorder could not finish the video: ${result.message}`;
        if (!result.ok) cancelled = true;
      }
    }
    await rec.writes;
    if (rec.file) await new Promise((resolve) => rec.file.end(resolve));
    if (rec.bar && !rec.bar.isDestroyed()) rec.bar.destroy();
    rec.bar = null;
    const win = deps.getWin();
    if (win?.isMinimized()) win.restore();
    win?.focus?.();

    if (cancelled) {
      current = null;
      await fs.rm(rec.dir, { recursive: true, force: true }).catch(() => {});
      state({ status: error ? 'error' : 'cancelled', error: error ?? null, projectId: rec.projectId });
      return;
    }

    state({ status: 'processing', projectId: rec.projectId });
    try {
      const result = await buildRecording(rec, deps);
      current = null;
      if (rec.projectId) {
        deps.projects.linkSession(rec.projectId, rec.id);
        // A screen is not a browser tab: no browser window around it by default.
        const project = deps.projects.get(rec.projectId);
        const editor = project?.editor ?? {};
        if (!editor.frame?.window || editor.frame.window === 'light' || editor.frame.window === 'dark') {
          deps.projects.setEditor(rec.projectId, { ...editor, frame: { ...(editor.frame ?? {}), window: 'none' } });
        }
      }
      deps.analytics?.capture('manual_recording_finished', {
        duration_s: Math.round(result.rawMs / 1000),
        kept_s: Math.round(result.keptMs / 1000),
        clicks: result.clicks,
        input_log: rec.inputLog,
      });
      deps.send('library:changed');
      state({ status: 'done', projectId: rec.projectId, sessionId: rec.id, inputLog: rec.inputLog });
    } catch (err) {
      current = null;
      deps.analytics?.capture('manual_recording_failed', {});
      state({
        status: 'error',
        projectId: rec.projectId,
        error: `Castfy could not finish the recording: ${err?.message ?? err}`,
      });
    }
  }

  app.on('will-quit', () => current?.hook?.stop());
}

let keyNames = new Map();
function invert(obj) {
  return new Map(Object.entries(obj ?? {}).map(([name, code]) => [code, name]));
}
function keyName(code) {
  return keyNames.get(code) ?? String(code);
}
function comboName(e, name) {
  const mac = process.platform === 'darwin';
  return [
    e.ctrlKey ? 'Ctrl' : null,
    e.altKey ? (mac ? 'Option' : 'Alt') : null,
    e.shiftKey ? 'Shift' : null,
    e.metaKey ? (mac ? 'Cmd' : 'Win') : null,
    name,
  ]
    .filter(Boolean)
    .join('+');
}

/** Time in the raw capture for an epoch, paused time taken out; null while paused. */
function rawTime(rec, epoch) {
  let paused = 0;
  for (const p of rec.pauses) {
    if (epoch >= p.to) paused += p.to - p.from;
    else if (epoch >= p.from) return null;
  }
  return epoch - rec.startEpoch - paused;
}

/**
 * The stretches to keep: around every input, joined when the gap between them
 * is short. With no input at all (no click log), everything is kept.
 */
export function keepRanges(activity, totalMs) {
  const times = activity.filter((t) => t >= 0 && t <= totalMs).sort((a, b) => a - b);
  if (times.length === 0) return [{ startMs: 0, endMs: totalMs }];
  const ranges = [];
  let start = Math.max(0, times[0] - LEAD_MS - 300);
  let last = times[0];
  for (const t of times.slice(1)) {
    if (t - last > IDLE_MS) {
      ranges.push({ startMs: start, endMs: Math.min(totalMs, last + TAIL_MS) });
      start = Math.max(0, t - LEAD_MS);
    }
    last = t;
  }
  ranges.push({ startMs: start, endMs: Math.min(totalMs, last + TAIL_MS + 500) });
  return ranges.filter((r) => r.endMs - r.startMs >= 200);
}

/** Where a raw time lands in the cut video; null when it was cut. */
function toVideo(ranges, t) {
  let offset = 0;
  for (const r of ranges) {
    if (t >= r.startMs && t <= r.endMs) return Math.round(offset + (t - r.startMs));
    offset += r.endMs - r.startMs;
  }
  return null;
}

/**
 * The steps a manual recording is made of, from its input: a click (a double
 * click is one), a stretch of typing, a shortcut. Times are raw.
 */
export function inputSteps({ clicks, keys }) {
  const steps = [];
  for (const c of clicks) {
    const prev = steps.at(-1);
    if (
      prev?.action === 'click' &&
      c.t - prev.t < DOUBLE_CLICK_MS &&
      Math.hypot(c.x - prev.x, c.y - prev.y) < 8
    ) {
      prev.double = true;
      continue;
    }
    steps.push({ action: 'click', t: c.t, x: c.x, y: c.y });
  }
  let typing = null;
  for (const k of [...keys].sort((a, b) => a.t - b.t)) {
    if (k.combo) {
      typing = null;
      steps.push({ action: 'pressKey', t: k.t, combo: k.combo });
      continue;
    }
    if (typing && k.t - typing.end < TYPING_GAP_MS) {
      typing.end = k.t;
      typing.count += 1;
    } else {
      typing = { action: 'fill', t: k.t, end: k.t, count: 1 };
      steps.push(typing);
    }
  }
  steps.sort((a, b) => a.t - b.t);
  // Typing zooms on where it goes: the last click before it.
  let lastClick = null;
  for (const s of steps) {
    if (s.action === 'click') lastClick = s;
    if (s.action === 'fill' && lastClick) {
      s.x = lastClick.x;
      s.y = lastClick.y;
    }
  }
  return steps;
}

/** m:ss of a time in the finished video. */
const clock = (ms) => {
  const sec = Math.round(ms / 1000);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
};

const DESCRIBE = {
  click: (s, ms) => `${s.double ? 'Double-clicked' : 'Clicked'} at ${clock(ms)}`,
  fill: (s, ms) => `Typed ${s.count === 1 ? 'a key' : `${s.count} keys`} at ${clock(ms)}`,
  pressKey: (s, ms) => `Pressed ${s.combo} at ${clock(ms)}`,
};

async function buildRecording(rec, deps) {
  if (rec.startEpoch == null) throw new Error('the recording never started.');
  const stopEpoch = rec.stopEpoch ?? Date.now();
  if (rec.pausedAt != null) rec.pauses.push({ from: rec.pausedAt, to: stopEpoch });
  const rawMs = Math.max(0, rawTime(rec, stopEpoch) ?? stopEpoch - rec.startEpoch);
  const { display } = rec;

  // Everything in logical pixels from the recorded screen's corner, raw times.
  const local = (e) => ({
    ...e,
    t: rawTime(rec, e.t),
    x: e.x == null ? e.x : e.x - display.bounds.x,
    y: e.y == null ? e.y : e.y - display.bounds.y,
  });
  const visible = (e) =>
    e.t != null && (e.x == null || (e.x >= 0 && e.y >= 0 && e.x <= display.bounds.width && e.y <= display.bounds.height));
  const clicks = rec.clicks.map(local).filter(visible);
  const keys = rec.keys.map(local).filter((k) => k.t != null);
  const moves = rec.moves.map(local).filter(visible);

  const steps = inputSteps({ clicks, keys });
  const ranges = rec.inputLog
    ? keepRanges([...steps.map((s) => s.t), ...steps.map((s) => s.end ?? s.t), ...moves.map((m) => m.t)], rawMs)
    : [{ startMs: 0, endMs: rawMs }];
  const keptMs = ranges.reduce((sum, r) => sum + (r.endMs - r.startMs), 0);

  const raw = path.join(rec.dir, rec.rawFile ?? RAW_FILE);
  // The native recorder never records Castfy's windows: nothing to cover.
  const cover = rec.native ? null : await barCover(rec, deps.mcpEntry(), raw, rawMs);
  await cutVideo(deps.mcpEntry(), raw, ranges, path.join(rec.dir, 'demo.mp4'), cover);
  await coverImage(deps.mcpEntry(), path.join(rec.dir, 'demo.mp4'), path.join(rec.dir, 'assets', 'step-001.png'));

  // One clip per kept stretch: a zoom does not cross a cut.
  let offset = 0;
  const clipOf = ranges.map((r, i) => {
    const clip = { id: i + 1, startMs: offset, endMs: offset + (r.endMs - r.startMs) };
    offset = clip.endMs;
    return clip;
  });
  const stepRows = [];
  const events = new Map(clipOf.map((c) => [c.id, []]));
  for (const s of steps) {
    const ms = toVideo(ranges, s.t);
    if (ms == null) continue;
    const endMs = toVideo(ranges, s.end ?? s.t) ?? ms;
    const id = stepRows.length + 1;
    stepRows.push({
      id,
      action: s.action,
      description: DESCRIBE[s.action](s, ms),
      timestamp: new Date(rec.startEpoch + s.t).toISOString(),
      duration: Math.max(300, endMs - ms),
      videoStartMs: ms,
      videoEndMs: Math.max(ms + 300, endMs),
      quality: 'ok',
      excludeFromFinal: false,
      success: true,
      details: {
        ...(s.x != null ? { at: { x: Math.round(s.x), y: Math.round(s.y) } } : {}),
        ...(s.combo ? { key: s.combo } : {}),
        ...(s.count ? { keys: s.count } : {}),
      },
    });
    if (s.x != null && (s.action === 'click' || s.action === 'fill')) {
      const clip = clipOf.find((c) => ms >= c.startMs && ms <= c.endMs);
      events.get(clip?.id)?.push({
        type: 'click',
        ms,
        x: Math.round(s.x),
        y: Math.round(s.y),
        ...(s.action === 'fill' ? { action: 'fill' } : {}),
      });
    }
  }

  const project = rec.projectId ? deps.projects.get(rec.projectId) : null;
  const title = project?.title || 'Screen recording';
  const segments = {
    sessionId: rec.id,
    manual: true,
    viewport: { width: display.bounds.width, height: display.bounds.height },
    segments: clipOf.map((c) => ({
      id: c.id,
      label: clipOf.length > 1 ? `Part ${c.id}` : 'Recording',
      stepIds: [],
      inVideo: true,
      kept: true,
      startMs: c.startMs,
      endMs: c.endMs,
      durationMs: c.endMs - c.startMs,
      events: events.get(c.id) ?? [],
    })),
    // Where each clip came from in the raw capture, to undo a cut later.
    rawRanges: ranges,
  };
  const meta = {
    sessionId: rec.id,
    title,
    manual: true,
    startedAt: new Date(rec.startEpoch).toISOString(),
    completedAt: new Date(stopEpoch).toISOString(),
    summary: {
      totalSteps: stepRows.length,
      successCount: stepRows.length,
      failureCount: 0,
      totalDuration: keptMs,
    },
    idleEvents: [],
    steps: stepRows,
  };
  await fs.writeFile(path.join(rec.dir, 'segments.json'), `${JSON.stringify(segments, null, 2)}\n`);
  await fs.writeFile(path.join(rec.dir, 'steps.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return { rawMs, keptMs, clicks: clicks.length };
}

async function ffmpegPath(mcpEntry) {
  const mod = await import(pathToFileURL(path.join(path.dirname(mcpEntry), 'generator', 'ffmpeg.js')).href);
  return mod.resolveFfmpegPath();
}

/** A frame of the raw capture taken before the bar showed, in seconds. */
const CLEAN_FRAME_S = 0.12;
/** How far the captured frames run behind the clock, at most. */
const CAPTURE_LAG_MS = 700;

/**
 * Where the record bar shows in the raw capture, if it does. macOS 15 and
 * later ignore content protection, and Linux has none, so the capture is
 * checked: the bar's red stop button where the bar was means it was recorded.
 * Returns the spots to cover, in capture pixels and raw times, or null.
 */
/** The native macOS recorder, where it was built into the app; else null. */
function nativeRecorderPath() {
  // Tests: a stand-in that speaks the same protocol, on any system.
  const override = process.env.CASTFY_NATIVE_RECORDER;
  if (override) return existsSync(override) ? override : null;
  if (process.platform !== 'darwin') return null;
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'castfy-screen-recorder'),
    // Development: pnpm build:mac-recorder.
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'build', 'native', 'castfy-screen-recorder'),
  ];
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

/** The display in pixels, at most 4K wide, in even numbers. */
function nativeSize(display) {
  let width = Math.round(display.size.width * display.scaleFactor);
  let height = Math.round(display.size.height * display.scaleFactor);
  if (width > NATIVE_MAX_WIDTH) {
    height = Math.round((height * NATIVE_MAX_WIDTH) / width);
    width = NATIVE_MAX_WIDTH;
  }
  return { width: width - (width % 2), height: height - (height % 2) };
}

/**
 * Starts the native recorder on the recording's display, leaving out every
 * window of this app (the bar, the countdown). Resolves once its first frame
 * is written, with { epoch, send, stop, kill, exited }.
 */
function startNative(rec, size) {
  const bin = nativeRecorderPath();
  if (!bin) return Promise.reject(new Error('not built'));
  const proc = spawn(
    bin,
    [
      '--display', String(rec.display.id),
      '--out', path.join(rec.dir, NATIVE_RAW_FILE),
      '--width', String(size.width),
      '--height', String(size.height),
      '--fps', String(FPS),
      '--exclude-pid', String(process.pid),
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] }
  );
  let message = '';
  let stopped = false;
  const listeners = new Set();
  let buffer = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.event === 'error') message = event.message ?? 'unknown error';
      if (event.event === 'stopped') stopped = true;
      for (const listener of listeners) listener(event);
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    if (!message) message = String(chunk).trim().slice(0, 300);
  });
  proc.stdin.on('error', () => {});
  const exited = new Promise((resolve) => {
    proc.on('error', (err) => resolve({ ok: false, message: err.message }));
    proc.on('exit', (code, signal) =>
      resolve(stopped && code === 0 ? { ok: true } : { ok: false, message: message || `exited (${signal ?? code})` })
    );
  });
  const send = (command) => {
    if (proc.exitCode == null && proc.stdin.writable) proc.stdin.write(`${command}\n`);
  };
  const kill = () => {
    if (proc.exitCode == null) proc.kill('SIGKILL');
  };
  const stop = async () => {
    send('stop');
    const timeout = new Promise((resolve) =>
      setTimeout(() => resolve({ ok: false, message: 'it did not finish in time' }), 20_000)
    );
    const result = await Promise.race([exited, timeout]);
    kill();
    return result;
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      kill();
      reject(new Error('no frame in time'));
    }, NATIVE_START_MS);
    listeners.add((event) => {
      if (event.event !== 'started') return;
      clearTimeout(timer);
      resolve({ epoch: event.epochMs, send, stop, kill, exited });
    });
    exited.then((result) => {
      clearTimeout(timer);
      reject(new Error(result.message ?? 'exited'));
    });
  });
}

async function barCover(rec, mcpEntry, raw, rawMs) {
  const { display } = rec;
  // The same place logged twice in a row (a move event as it shows) is one spot.
  const logged = rec.barSpots.filter(
    (s, i, all) => i === 0 || s.x !== all[i - 1].x || s.y !== all[i - 1].y
  );
  const spots = logged
    .map((s, i) => {
      const next = logged[i + 1];
      const fromMs = rawTime(rec, s.t) ?? 0;
      // The capture runs a little behind the clock: the bar stays covered
      // where it was for a moment after it moves.
      const toMs = next ? (rawTime(rec, next.t) ?? rawMs) + CAPTURE_LAG_MS : rawMs + CAPTURE_LAG_MS;
      return { ...s, fromMs: Math.max(0, fromMs), toMs: Math.min(rawMs + CAPTURE_LAG_MS, toMs) };
    })
    .filter((s) => s.toMs > s.fromMs);
  if (spots.length === 0) return null;
  const capture = rec.captureSize ?? {
    width: Math.round(display.size.width * display.scaleFactor),
    height: Math.round(display.size.height * display.scaleFactor),
  };
  const scale = capture.width / display.size.width;
  const even = (n) => Math.max(2, Math.floor(n / 2) * 2);
  const boxes = spots
    .map((s) => {
      // In capture pixels, kept off the frame's edges.
      const x = Math.max(1, Math.round((s.x - display.bounds.x) * scale));
      const y = Math.max(1, Math.round((s.y - display.bounds.y) * scale));
      const w = Math.min(even(s.width * scale), capture.width - x - 1);
      const h = Math.min(even(s.height * scale), capture.height - y - 1);
      return { fromMs: s.fromMs, toMs: s.toMs, x, y, w, h };
    })
    .filter((b) => b.w > 8 && b.h > 8);
  if (boxes.length === 0) return null;
  // Looked for in the spot it stayed longest, once it has had time to show there.
  const longest = boxes.reduce((a, b) => (b.toMs - b.fromMs > a.toMs - a.fromMs ? b : a));
  const atMs = Math.min(longest.toMs - CAPTURE_LAG_MS, longest.fromMs + 900);
  // And in its middle too: paused, the button is grey.
  const midMs = (longest.fromMs + longest.toMs) / 2;
  const shows =
    (await redShows(mcpEntry, raw, atMs, longest, capture)) ||
    (await redShows(mcpEntry, raw, midMs, longest, capture));
  if (!shows) return null;
  return { boxes, cleanS: CLEAN_FRAME_S };
}

/** Whether the bar's red (the stop button and the time) is in a box of one frame. */
async function redShows(mcpEntry, raw, atMs, box, capture) {
  const ffmpeg = await ffmpegPath(mcpEntry);
  try {
    const { stdout } = await execFileAsync(
      ffmpeg,
      [
        '-v',
        'error',
        '-i',
        raw,
        '-ss',
        (Math.max(0, atMs) / 1000).toFixed(3),
        '-frames:v',
        '1',
        '-vf',
        `scale=${capture.width}:${capture.height},crop=${box.w}:${box.h}:${box.x}:${box.y}`,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }
    );
    let red = 0;
    for (let i = 0; i + 2 < stdout.length; i += 3) {
      if (stdout[i] > 190 && stdout[i + 1] < 120 && stdout[i + 2] < 120) red++;
    }
    // The stop ring and the time are a few hundred pixels at any scale.
    return red > (box.w * box.h) / 400;
  } catch {
    return false;
  }
}

/**
 * Covers the record bar where the system recorded it, with that same spot
 * from a frame taken before the bar showed: often the Dock or the taskbar,
 * which do not change.
 */
function coverFilter(cover) {
  if (!cover) return { prefix: '', label: '[0:v]' };
  const n = cover.boxes.length;
  const parts = [
    `[0:v]split=2[base][still]`,
    `[still]trim=start=${cover.cleanS}:end=${(cover.cleanS + 0.2).toFixed(2)},setpts=PTS-STARTPTS,trim=end_frame=1${
      n > 1 ? `,split=${n}${cover.boxes.map((_, i) => `[c${i}]`).join('')}` : '[c0]'
    }`,
  ];
  let last = '[base]';
  cover.boxes.forEach((b, i) => {
    parts.push(`[c${i}]crop=${b.w}:${b.h}:${b.x}:${b.y}[p${i}]`);
    const enable = `between(t,${(b.fromMs / 1000).toFixed(3)},${(b.toMs / 1000).toFixed(3)})`;
    parts.push(`${last}[p${i}]overlay=${b.x}:${b.y}:eof_action=repeat:enable='${enable}'[o${i}]`);
    last = `[o${i}]`;
  });
  return { prefix: `${parts.join(';')};`, label: last };
}

/** The kept stretches, joined, at a steady frame rate, as H.264 (what the studio plays best). */
async function cutVideo(mcpEntry, source, ranges, out, cover = null) {
  const ffmpeg = await ffmpegPath(mcpEntry);
  const even = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
  const covered = coverFilter(cover);
  const parts = ranges.map(
    (r, i) => `[s${i}]trim=start=${(r.startMs / 1000).toFixed(3)}:end=${(r.endMs / 1000).toFixed(3)},setpts=PTS-STARTPTS[v${i}]`
  );
  const filter =
    covered.prefix +
    (ranges.length === 1
      ? `${covered.label}${parts[0].slice(4, -4)},fps=${FPS},${even},format=yuv420p[out]`
      : [
          `${covered.label}split=${ranges.length}${ranges.map((_, i) => `[s${i}]`).join('')}`,
          ...parts,
          `${ranges.map((_, i) => `[v${i}]`).join('')}concat=n=${ranges.length}:v=1:a=0,fps=${FPS},${even},format=yuv420p[out]`,
        ].join(';'));
  await execFileAsync(
    ffmpeg,
    [
      '-y',
      '-i',
      source,
      '-filter_complex',
      filter,
      '-map',
      '[out]',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-movflags',
      '+faststart',
      out,
    ],
    { maxBuffer: 16 * 1024 * 1024 }
  );
}

/** A still for the library card. */
async function coverImage(mcpEntry, video, out) {
  const ffmpeg = await ffmpegPath(mcpEntry);
  await execFileAsync(ffmpeg, ['-y', '-ss', '1', '-i', video, '-frames:v', '1', '-vf', 'scale=640:-2', out]).catch(
    () => execFileAsync(ffmpeg, ['-y', '-i', video, '-frames:v', '1', '-vf', 'scale=640:-2', out])
  );
}
