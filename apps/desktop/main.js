import { randomBytes } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  app,
  BaseWindow,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  net,
  protocol,
  screen,
  shell,
  systemPreferences,
  WebContentsView,
} from 'electron';
import chokidar from 'chokidar';
import { Account } from './account.js';
import { buildCommand, detectAgents, modelFor, pickAgent } from './agents.js';
import { ClaudeStream, OpenCodeStream, readAgentLog, saveAgentLog, TextStream } from './agent-events.js';
import { RUN_USAGE_FILE, saveRunUsage } from './run-usage.js';
import { buildReport } from './report.js';
import { browserStatus, installBrowsers } from './browsers.js';
import {
  connectClient,
  detectClients,
  disconnectClient,
  openCodeRunConfig,
  writeRunMcpConfig,
} from './clients.js';
import { ProjectStore } from './projects.js';
import { ensureSourceVideo } from './ensure-source.js';
import { agentEnv, openLogin, signedIn } from './agent-auth.js';
import { PROGRESS_FILE, ProgressTail } from './progress.js';
import { RunStore, resolveUnfinished } from './runs.js';
import { SettingsStore } from './settings.js';
import {
  adoptLoginShellPath,
  agentSpawn,
  killRunTree,
  mcpLaunch,
  spawnOptionsForRun,
} from './platform.js';
import { devtoolsEndpoint, openRecordingWindow, sanitizeInput } from './recording-window.js';
import { addZoom, readZoomTrack, saveZoomOff } from './zoom-track.js';
import { Updater } from './updater.js';
import { Analytics } from './analytics.js';
import { registerManualRecording } from './manual-recording.js';
import { getVideoMetadata } from '@remotion/renderer';

const dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Export and re-cut load on first use, not at startup.
 *
 * export.js pulls in Remotion's bundler and renderer — rspack, esbuild and a
 * native compositor. Imported eagerly, any one of those failing to load took
 * the whole app down before a window opened; loaded here, the same failure is
 * an error on the Export button and everything else still works.
 */
const loadExport = () => import('./export.js');
const loadRecut = () => import('./recut.js');

/** Assigned once the app is ready and userData has a real path. */
let runs = new RunStore('');
let projects = new ProjectStore('');
let settings = new SettingsStore('');
/** @type {Account | null} */
let account = null;
/** Usage events (analytics.js), from initStores on. */
let analytics = null;

/**
 * The backend a packaged app talks to, shipped with it (castfy.config.json).
 * An installed app gets no environment variables, so this file is the only
 * way it learns the production Convex deployment.
 */
async function shippedConfig() {
  try {
    return JSON.parse(await fs.readFile(path.join(dirname, 'castfy.config.json'), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * The website that hosts sign-in (/device) and Better Auth (/api/auth).
 * CASTFY_WEB_URL wins; packaged, castfy.config.json; in dev, apps/web on its
 * dev port.
 */
async function webUrl() {
  const configured = process.env.CASTFY_WEB_URL?.trim();
  if (configured) return configured;
  if (!app.isPackaged) return 'http://localhost:3003';
  return (await shippedConfig()).webUrl?.trim() || 'https://www.castfy.app';
}

/**
 * The Convex backend (.convex.cloud) the app reads plans and usage from.
 * CASTFY_CONVEX_URL wins; packaged, castfy.config.json; in dev, the
 * deployment `npx convex dev` wrote to packages/backend/.env.local, so the
 * app follows the backend.
 */
async function convexUrl() {
  const configured = process.env.CASTFY_CONVEX_URL?.trim();
  if (configured) return configured;
  if (app.isPackaged) return (await shippedConfig()).convexUrl?.trim() || null;
  try {
    const env = await fs.readFile(path.resolve(dirname, '../../packages/backend/.env.local'), 'utf8');
    return env.match(/^CONVEX_URL=(.+)$/m)?.[1].trim() ?? null;
  } catch {
    return null;
  }
}

/**
 * Name the app before anything reads a path: userData becomes %APPDATA%\Castfy,
 * so the library root below lands on exactly the folder the MCP writes into.
 */
app.setName('Castfy');

/**
 * Same resolution the MCP uses (castfy0 src/session/manager.ts). The two
 * processes never talk — agreeing on this directory IS the integration.
 */
/** The recorder key's file name in the library (account.js ensureRecorderKey). */
const RECORDER_KEY_FILE = '.castfy-recorder.json';

function libraryRoot() {
  const configured = process.env.CASTFY0_OUTPUT_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(app.getPath('userData'), 'recordings');
}

/**
 * Path to the MCP entrypoint the app registers into each client. In a packaged
 * build this becomes the bundled copy under process.resourcesPath; during the
 * spike it is the local castfy0 checkout. CASTFY0_MCP_ENTRY overrides both,
 * mirroring the escape hatch the server-side agent already uses.
 */
function mcpEntry() {
  const override = process.env.CASTFY0_MCP_ENTRY?.trim();
  if (override) return path.resolve(override);
  const bundled = path.join(process.resourcesPath || '', 'castfy0-mcp', 'dist', 'index.js');
  if (!app.isPackaged) {
    return path.resolve(dirname, '../../../castfy0/dist/index.js');
  }
  return bundled;
}

/**
 * The tools castfy0 exposes. Kept for reference and for allowlisting in clients
 * that support it — Codex is not one of them: in exec mode it ignores per-tool
 * approval settings entirely.
 */
const CASTFY0_TOOLS = [
  'castfy0_start',
  'castfy0_end',
  'castfy0_navigate',
  'castfy0_click',
  'castfy0_fill',
  'castfy0_select',
  'castfy0_hover',
  'castfy0_scroll',
  'castfy0_press_key',
  'castfy0_snapshot',
  'castfy0_screenshot',
  'castfy0_wait',
  'castfy0_assert',
  'castfy0_status',
  'castfy0_think_start',
  'castfy0_think_end',
  'castfy0_narration_plan',
  'castfy0_set_narration',
  'castfy0_exclude_step',
  'castfy0_mark_retake',
];

/**
 * What a correct castfy0 registration looks like for this install. Connecting
 * writes it; detection compares against it, so a registration made by an older
 * build reads as "needs reconnecting" instead of failing at record time.
 */
function expectedRegistration() {
  return {
    mcpEntry: mcpEntry(),
    outputDir: libraryRoot(),
    browsersPath: browsersPath(),
    launch: mcpLaunch({ packaged: app.isPackaged, execPath: process.execPath }),
  };
}

/**
 * Best variant first; the renderer plays the first one present.
 *
 * `source` sits below the finished variants on purpose. It is uncut footage, so
 * it must never win "show me the result" — but it is the untrimmed timeline the
 * editor measures cuts against, and editingSource() picks it there.
 */
const VIDEO_VARIANTS = [
  ['audioClean', 'demo-with-audio-clean.mp4'],
  ['audio', 'demo-with-audio.mp4'],
  ['clean', 'demo-clean.webm'],
  ['source', 'demo-source.mp4'],
  ['raw', 'demo.webm'],
  /**
   * The segment recorder's video. It is already the finished demo — nothing to
   * cut — and already seek-friendly H.264, so it stands in as the raw footage
   * the editor and every fallback read.
   */
  ['raw', 'demo.mp4'],
];

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * A session directory is "complete" once steps.json exists — the packager writes
 * it at castfy0_end, so its presence is the signal that a run finished. Until
 * then the row shows as in-progress rather than being hidden, which is how you
 * see a recording appear live while the agent is still driving it.
 */
async function readSession(root, name) {
  const dir = path.join(root, name);
  const rec = { id: name, dir, title: name, status: 'recording', videos: {} };

  try {
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'steps.json'), 'utf8'));
    rec.title = meta.title || name;
    rec.startUrl = meta.startUrl;
    rec.startedAt = meta.startedAt;
    rec.completedAt = meta.completedAt;
    rec.summary = meta.summary;
    rec.stepCount = meta.steps?.length ?? 0;
    // Recorded by the user on their own screen (manual-recording.js).
    if (meta.manual) rec.manual = true;
    rec.status = 'complete';
  } catch {
    // No steps.json yet: still running, or it died before packaging.
  }

  for (const [key, file] of VIDEO_VARIANTS) {
    if (rec.videos[key]) continue;
    if (await exists(path.join(dir, file))) {
      rec.videos[key] = `castfy://app/${MEDIA_PREFIX}${encodeURIComponent(name)}/${encodeURIComponent(file)}`;
    }
  }
  if (await exists(path.join(dir, 'guide.md'))) rec.guide = true;
  const usage = await readJson(path.join(dir, RUN_USAGE_FILE));
  if (usage) rec.usage = usage;

  // Cover image: the first step screenshot the run captured. Free, already on
  // disk, and an actual frame of the demo rather than a generic placeholder.
  try {
    const shots = (await fs.readdir(path.join(dir, 'assets')))
      .filter((name2) => /\.(png|jpe?g|webp)$/i.test(name2))
      .sort();
    if (shots[0]) {
      rec.thumb = `castfy://app/${MEDIA_PREFIX}${encodeURIComponent(name)}/assets/${encodeURIComponent(shots[0])}`;
    }
  } catch {
    // No assets directory: a run that failed before its first screenshot.
  }

  const stat = await fs.stat(dir);
  rec.mtime = stat.mtimeMs;
  return rec;
}

async function scanLibrary() {
  const root = libraryRoot();
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return { root, sessions: [], missing: true };
  }

  const sessions = await Promise.all(
    entries.filter((e) => e.isDirectory()).map((e) => readSession(root, e.name))
  );

  // Disk says whether a run finished; the run store says what happened to one
  // that did not. Without this a crashed run reads as "recording" forever.
  const bySession = runs.bySession();
  for (const session of sessions) {
    if (session.status === 'complete') continue;
    const resolved = resolveUnfinished(session, bySession.get(session.id));
    session.status = resolved.status;
    if (resolved.error) session.error = resolved.error;
  }

  sessions.sort((a, b) => b.mtime - a.mtime);
  return { root, sessions, missing: false };
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function normaliseCuts(ranges) {
  return (ranges ?? []).map((c) => ({
    startMs: c.startMs,
    endMs: c.endMs,
    reason: c.reason ?? 'auto',
    stepIds: c.stepIds ?? [],
  }));
}

async function readTimeline(dir, steps) {
  const edits = await readJson(path.join(dir, 'edits.json'));
  const narration = await readJson(path.join(dir, 'narration.json'));
  const segments = await readJson(path.join(dir, 'segments.json'));

  const totalDurationMs =
    edits?.totalDurationMs ??
    narration?.totalDurationMs ??
    steps.reduce((end, s) => Math.max(end, (s.videoStartMs ?? 0) + (s.duration ?? 0)), 0);

  return {
    totalDurationMs,
/**
     * Two baselines, deliberately separate.
     *
     * aiCuts is the engine's original proposal, which recutSession preserves as
     * aiCutRanges the first time an edit is applied. appliedCuts is whatever the
     * clean video on disk was actually rendered from. Reading cutRanges for both
     * meant that after one Apply, "Reset to AI edit" restored the user's own
     * edit — the AI cut became unreachable while still sitting in the file.
     */
    aiCuts: normaliseCuts(edits?.aiCutRanges ?? edits?.cutRanges),
    appliedCuts: normaliseCuts(edits?.cutRanges),
    steps: steps
      .filter((s) => s.videoStartMs != null)
      .map((s) => ({
        id: s.id,
        action: s.action,
        description: s.description,
        startMs: s.videoStartMs,
        durationMs: s.duration ?? 0,
        excluded: Boolean(s.excludeFromFinal),
        failed: s.success === false,
      })),
    narration: (narration?.segments ?? []).map((seg) => ({
      stepId: seg.stepId,
      startMs: seg.startMs,
      endMs: seg.endMs,
      text: seg.text,
    })),
    zoom: await readZoomTrack(dir),
    // The clips a segment recording is made of, as the video track shows them.
    clips: (segments?.segments ?? [])
      .filter((seg) => seg.inVideo && Number.isFinite(seg.startMs) && Number.isFinite(seg.endMs))
      .map((seg) => ({ id: seg.id, label: seg.label, startMs: seg.startMs, endMs: seg.endMs })),
  };
}


async function getSession(id) {
  const root = libraryRoot();
  // Containment: the id reaches here from the renderer and is used as a path.
  const dir = path.resolve(root, id);
  if (dir === root || !dir.startsWith(root + path.sep)) return null;
  try {
    await fs.access(dir);
  } catch {
    return null;
  }

  const session = await readSession(root, path.basename(dir));
  if (session.status !== 'complete') {
    const resolved = resolveUnfinished(session, runs.bySession().get(session.id));
    session.status = resolved.status;
    if (resolved.error) session.error = resolved.error;
  }

  // Detail view extras the list does not need to carry.
  try {
    session.steps = JSON.parse(await fs.readFile(path.join(dir, 'steps.json'), 'utf8')).steps ?? [];
  } catch {
    session.steps = [];
  }

  /**
   * Everything the timeline draws, normalised into one shape.
   *
   * The clean cut is the engine's opinion about what to trim; surfacing its
   * ranges — with the reason each was made — is what lets someone disagree with
   * it. keepRanges are deliberately not carried: they are derived from cuts,
   * and having two editable copies of the same fact invites them to disagree.
   */
  session.timeline = await readTimeline(dir, session.steps);
  try {
    session.guideText = await fs.readFile(path.join(dir, 'guide.md'), 'utf8');
  } catch {
    session.guideText = null;
  }
  return session;
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'castfy',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);


const MIME_BY_EXT = {
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.vtt': 'text/vtt',
  '.srt': 'text/plain',
  '.json': 'application/json',
  '.md': 'text/markdown',
};

/**
 * Serves a file with byte-range support.
 *
 * Range handling is what makes video *seekable*. Without it the whole file comes
 * back with no Accept-Ranges, so the player can load and decode but cannot jump
 * — it kept showing the frame it first decoded while the timeline moved on.
 * Remotion asks for exact frames via media fragments (#t=12.4,12.43), and each
 * of those is a range request.
 */
async function serveMedia(absPath, rangeHeader) {
  const contentType = MIME_BY_EXT[path.extname(absPath).toLowerCase()] ?? 'application/octet-stream';

  let size;
  try {
    ({ size } = await fs.stat(absPath));
  } catch {
    return new Response('not found', { status: 404 });
  }

  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
  };

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader ?? '');
  if (!match) {
    const whole = await fs.readFile(absPath);
    return new Response(whole, {
      status: 200,
      headers: { ...baseHeaders, 'Content-Length': String(size) },
    });
  }

  // An open-ended suffix range ("bytes=-500") counts back from the end.
  let start = match[1] === '' ? size - Number(match[2]) : Number(match[1]);
  let end = match[2] === '' || match[1] === '' ? size - 1 : Number(match[2]);

  start = Math.max(0, Math.min(start, size - 1));
  end = Math.max(start, Math.min(end, size - 1));

  if (Number.isNaN(start) || Number.isNaN(end)) {
    return new Response('bad range', {
      status: 416,
      headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` },
    });
  }

  const handle = await fs.open(absPath, 'r');
  try {
    const length = end - start + 1;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    return new Response(buffer, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(length),
      },
    });
  } finally {
    await handle.close();
  }
}


/**
 * Turns an agent's exit into something worth showing.
 *
 * Agents report their own conditions — usage limits, missing auth — on stdout,
 * not stderr, and exit 1 with an empty stderr. Reading only stderr produced a
 * bare "exit 1" for a situation the user could act on immediately.
 */
/**
 * What an account that may not record is told: it has no plan (limit 0, as
 * Castfy has no free tier), or it used up free demos it had before that.
 */
export function noPlanMessage(limit) {
  return limit > 0
    ? `You've used your ${limit} free demos.`
    : 'Castfy needs a beta code or a purchase to record.';
}

/**
 * castfy0 refused to record: the account has no plan, or castfy0 could not
 * tell who is signed in (castfy0 src/session/entitlement.ts). The agent
 * passes the message on and often exits 0, so this is read whatever the exit
 * code.
 */
export function explainCastfyRefusal(text = '') {
  const spent = text.match(/used your (\d+) free Castfy demos/i);
  const noPlan = /Castfy needs a beta code or a purchase/i.test(text);
  if (spent || noPlan) {
    const limit = spent ? Number(spent[1]) : 0;
    return {
      message: noPlanMessage(limit),
      hint: 'Enter your beta code in Settings → Billing, or join the waitlist at castfy.app to get one.',
      limitReached: limit,
    };
  }
  if (/Castfy needs you to sign in before it can record/i.test(text)) {
    return {
      message: 'Castfy could not check your account before recording.',
      hint: 'Check your connection, or sign out and back in to Castfy, then try again.',
    };
  }
  return null;
}

export function explainAgentFailure({ code, stdout = '', stderr = '' }) {
  const text = `${stdout}\n${stderr}`;

  const refused = explainCastfyRefusal(text);
  if (refused) return refused;

  const limit = text.match(/[^\n]*(?:session limit|usage limit|rate limit)[^\n]*/i);
  if (limit) {
    return {
      message: limit[0].trim(),
      hint: 'Recordings run on your own subscription, so this resets with it.',
      usageLimit: true,
    };
  }

  /**
   * Agents' own wording for a missing or expired sign-in. Deliberately not a
   * bare "authenticate" or "unauthorized": castfy0 has a castfy0_authenticate
   * tool, and a site under test can answer 401, and both read as "not signed
   * in" to a looser pattern.
   */
  if (
    /not logged in|please (?:run )?\/?login|failed to authenticate|oauth session expired|auth(?:entication)?_failed/i.test(
      text
    )
  ) {
    return {
      message: 'That agent is not signed in.',
      hint: 'Sign in to it, then try again.',
      needsLogin: true,
    };
  }

  /**
   * Agents relay provider errors as raw JSON, sometimes twice in one line. The
   * useful sentence is the "message" field; the envelope around it is noise.
   */
  const jsonMessage = text.match(/"message"\s*:\s*"([^"]+)"/);
  if (jsonMessage) {
    const message = jsonMessage[1].trim();
    const unsupportedModel = /model is not supported/i.test(message);
    return {
      message,
      hint: unsupportedModel
        ? 'Set a model your account can use in ~/.codex/config.toml, e.g. model = "gpt-5.6-terra"'
        : null,
    };
  }

  if (/approval policy is never|requires approval/i.test(text)) {
    return {
      message: 'Codex blocked the recording tools.',
      hint: 'Codex will not run tools unattended unless its sandbox is bypassed. Turn that on in Settings → Agents.',
    };
  }

  if (/unexpected argument|unrecognized|Usage:/i.test(text)) {
    return {
      message: 'The agent rejected the request.',
      hint: text.trim().split('\n').slice(0, 2).join(' ').slice(0, 200),
    };
  }

  // Nothing recognised: show whatever it actually said, from either stream.
  const tail = (stdout.trim() || stderr.trim()).split('\n').slice(-3).join(' ').slice(-300);
  return {
    message: tail || `The recording failed (exit ${code}).`,
    hint: null,
  };
}

/** Media lives under this prefix so the app and its recordings share an origin. */
const MEDIA_PREFIX = '__media/';

/** Refuses to serve anything that escapes `root`, however the path was built. */
function resolveWithin(root, relative) {
  const abs = path.resolve(root, relative);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

/**
 * Serves the app from castfy://app/ instead of file://.
 *
 * This is not cosmetic. Over file:// a root-absolute path like
 * "/raycast/foo.webp" resolves against the drive root — the renderer really was
 * asking for C:\raycast\foo.webp — and the UI builds paths like that at
 * runtime, so no bundler setting can fix it. A custom scheme gives the page a
 * real origin, and those paths resolve inside the app again.
 *
 * Recordings are served from the same origin under __media/ rather than a
 * second host, so video requests are not cross-origin.
 */
function registerAppProtocol() {
  const rendererRoot = path.join(dirname, 'dist-renderer');

  protocol.handle('castfy', async (request) => {
    const url = new URL(request.url);
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');

    if (rel.startsWith(MEDIA_PREFIX)) {
      const abs = resolveWithin(libraryRoot(), rel.slice(MEDIA_PREFIX.length));
      if (!abs) return new Response('forbidden', { status: 403 });
      return serveMedia(abs, request.headers.get('range'));
    }

    // Anything else is a file from the built renderer.
    const abs = resolveWithin(rendererRoot, rel || 'index.html');
    if (!abs) return new Response('forbidden', { status: 403 });
    try {
      return await net.fetch(pathToFileURL(abs).toString());
    } catch {
      return new Response('not found', { status: 404 });
    }
  });
}

/** Reads "--flag value" from argv. */
function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
}

/** Lets the app open straight onto a route, e.g. --route /setup. */
function startRoute() {
  const route = argValue('--route');
  return route ? `#${route.startsWith('/') ? route : `/${route}`}` : '';
}

let win = null;
/** The studio's web contents: what the app's UI runs in. */
let ui = null;

/**
 * The main window holds the studio as a view of its own, so the recording
 * browser can sit underneath it (recording-window.js).
 */
function createWindow() {
  win = new BaseWindow({
    width: 1180,
    height: 780,
    backgroundColor: '#0b0b0d',
    title: 'Castfy',
  });
  const studio = new WebContentsView({ webPreferences: { preload: path.join(dirname, 'preload.cjs') } });
  studio.setBackgroundColor('#0b0b0d');
  win.contentView.addChildView(studio);
  const fit = () => {
    const { width, height } = win.getContentBounds();
    studio.setBounds({ x: 0, y: 0, width, height });
  };
  fit();
  win.on('resize', fit);
  win.on('closed', () => {
    if (!studio.webContents.isDestroyed()) studio.webContents.close();
    win = null;
    ui = null;
  });
  ui = studio.webContents;

  // Renderer errors otherwise only exist inside devtools, which is no help when
  // the window is being driven headlessly or by someone reporting a bug.
  ui.on('console-message', (_event, level, message, line, sourceId) => {
    if (level < 2) return; // warnings and errors only
    const where = sourceId ? ` (${path.basename(sourceId)}:${line})` : '';
    console.error(`[renderer] ${message}${where}`);
  });
  ui.on('render-process-gone', (_e, details) => {
    console.error('[renderer] process gone:', details.reason);
  });

  // Dev runs against Vite so the renderer hot-reloads; the packaged app loads
  // the build from disk.
  const devServer = process.env.CASTFY_DEV_SERVER;
  if (devServer) {
    ui.loadURL(devServer);
    ui.openDevTools({ mode: 'detach' });
  } else {
    // Not loadFile: file:// would break every root-absolute asset path.
    ui.loadURL(`castfy://app/index.html${startRoute()}`);
  }

  const shot = argValue('--shot');
  if (shot) {
    ui.once('did-finish-load', async () => {
      // Wait for content, not just for load: the gate resolves asynchronously
      // and renders nothing until it knows whether setup is needed.
      const deadline = Date.now() + 20000;
      let markup = 0;
      while (Date.now() < deadline) {
        markup = await ui
          .executeJavaScript('document.getElementById("root")?.innerHTML.length ?? 0')
          .catch(() => 0);
        // The gate and the detect() spinner both render early; wait for the
        // screen's own copy so the capture is not of a loading state.
        const settled = await ui
          .executeJavaScript(
            `(() => {
              const t = document.body.innerText;
              if (t.includes('Looking for agents')) return false;
              // Either a text-heavy screen, or one with a laid-out timeline.
              const scrubber = document.querySelector('[data-castfy="scrubber"]');
              if (scrubber && scrubber.getBoundingClientRect().width > 50) return true;
              return t.length > 40;
            })()`
          )
          .catch(() => false);
        if (markup > 500 && settled) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      // Optionally scrub to a position first, so a specific moment can be seen.
      const seekRatio = Number(argValue('--seek-ratio'));
      if (Number.isFinite(seekRatio)) {
        await ui
          .executeJavaScript(
            `(() => {
              const el = document.querySelector('[data-castfy="scrubber"]');
              if (!el) return false;
              const r = el.getBoundingClientRect();
              const x = r.left + r.width * ${seekRatio};
              const y = r.top + r.height / 2;
              const o = { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1 };
              el.dispatchEvent(new PointerEvent('pointerdown', o));
              el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }));
              return true;
            })()`
          )
          .catch(() => false);
        await new Promise((r) => setTimeout(r, 2500));
      }

      // One more beat so fonts and images settle before the frame is grabbed.
      await new Promise((r) => setTimeout(r, 1200));

      const url = await ui.executeJavaScript('location.href').catch(() => '?');
      const text = await ui
        .executeJavaScript('document.body.innerText.slice(0, 300)')
        .catch(() => '');
      console.log(`--- on screen ---\n${text}\n-----------------`);
      // capturePage returns an empty frame for a window the compositor has
      // not drawn, so make sure it is actually on screen first.
      win.show();
      win.focus();
      await new Promise((r) => setTimeout(r, 800));

      const bounds = win.getContentBounds();
      const image = await ui.capturePage({
        x: 0,
        y: 0,
        width: bounds.width,
        height: bounds.height,
      });
      const png = image.toPNG();
      console.log(`frame: ${image.getSize().width}x${image.getSize().height}, ${png.length} bytes`);
      await fs.writeFile(shot, png);
      console.log(`captured ${shot} — ${markup} bytes of markup at ${url}`);
      app.exit(0);
    });
  }
}

/**
 * Depth 2 catches both a new session folder and the steps.json inside it. The
 * debounce matters: ffmpeg and Playwright write in bursts, and an un-debounced
 * watcher would rescan dozens of times per second during a render.
 */
function watchLibrary() {
  const root = libraryRoot();
  let timer = null;
  const watcher = chokidar.watch(root, { depth: 2, ignoreInitial: true });

  // A folder appearing while a run is live is that run's output. This is the
  // only chance to make the link: the app never learns the session id any other
  // way, because the MCP generates it inside castfy0_start.
  watcher.on('addDir', (dir) => {
    if (path.dirname(dir) === root) runs.observe(path.basename(dir));
  });

  /**
   * The live view of a run. castfy0 appends to <session>/progress.jsonl as it
   * goes; each new line is forwarded to the window as it lands. Seeing the file
   * also attributes its folder to the live run, in case the folder appeared
   * before the watcher noticed it.
   */
  progressTail = new ProgressTail((sessionId, events) => {
    runs.observe(sessionId);
    ui?.send('demo:progress', { sessionId, events });
    // castfy0 says which browser it records in. When it is its own, the
    // recording view would only ever show its placeholder: close it, so the
    // studio shows castfy0's live frame instead.
    const chosen = events.findLast((e) => e.type === 'browser');
    if (chosen && !chosen.host && recording) {
      if (chosen.error) console.error(`[recording] castfy0 uses its own browser: ${chosen.error}`);
      closeRecording();
    }
  });
  const tail = progressTail;
  const onFile = (file) => {
    const isProgress =
      path.basename(file) === PROGRESS_FILE && path.dirname(path.dirname(file)) === root;
    if (isProgress) tail.read(file);
  };
  watcher.on('add', onFile);
  watcher.on('change', onFile);

  const ping = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ui?.send('library:changed'), 400);
  };
  watcher.on('all', ping);
  app.on('before-quit', () => watcher.close());
}

/**
 * The recording browser is a window of Castfy's own, driven by castfy0 over
 * the DevTools protocol (recording-window.js). Port 0: Chromium picks a free
 * port on 127.0.0.1 and writes it to userData/DevToolsActivePort.
 */
app.commandLine.appendSwitch('remote-debugging-port', '0');

/**
 * A page that is never drawn on screen is not a normal page to Chromium on
 * macOS. The recording view is covered by the studio and Castfy may be behind
 * another app while it records; keep it rendering at full rate regardless.
 */
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

/** The open recording browser, while a run is going. */
let recording = null;

/** Closes the recording browser and tells the studio its frames have stopped. */
function closeRecording() {
  recording?.close();
  recording = null;
  ui?.send('recording:state', null);
}

/**
 * Where castfy0 learns about the recording window. The agent starts castfy0
 * from its own MCP settings, with only the variables written there, so the
 * run's environment never reaches it; the library folder, which those
 * settings name, does. castfy0 reads this file (castfy0 src/session/browser.ts).
 */
const HOST_FILE = '.castfy-host.json';

/** An Edge voice name from the renderer ("en-US-AriaNeural"), or false for none. */
function edgeVoice(voice) {
  return typeof voice === 'string' && /^[a-z]{2,3}-[A-Z]{2,4}-[A-Za-z]+Neural$/.test(voice) ? voice : false;
}

/**
 * Also carries the run's voiceover: an Edge voice name, or false for none.
 * Written for every run, with or without a browser to hand over.
 */
async function writeHostFile({ endpoint, marker, voice }) {
  const file = path.join(libraryRoot(), HOST_FILE);
  await fs.mkdir(libraryRoot(), { recursive: true });
  // Written beside it and renamed, so castfy0 never reads half a file.
  const content = { ...(endpoint ? { endpoint, marker } : {}), voice: edgeVoice(voice), pid: process.pid };
  await fs.writeFile(`${file}.tmp`, JSON.stringify(content), 'utf8');
  await fs.rename(`${file}.tmp`, file);
}

function removeHostFile() {
  return fs.rm(path.join(libraryRoot(), HOST_FILE), { force: true }).catch(() => {});
}

ipcMain.on('recording:input', (_e, event) => {
  const safe = sanitizeInput(event);
  if (safe) recording?.input(safe);
});

/**
 * `electron . --scan` prints the library as JSON and exits — the same code path
 * the window uses, so the data layer can be checked without eyeballing the UI.
 */
if (process.argv.includes('--scan')) {
  app.whenReady().then(async () => {
    await initStores();
    console.log(JSON.stringify(await scanLibrary(), null, 2));
    app.exit(0);
  });
}

/** Where Playwright keeps its browsers, and where Chromium is downloaded to. */
function browsersPath() {
  return process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(app.getPath('userData'), 'browsers');
}

/** Remotion entry — bundled at runtime, so it ships as source, not a build. */
function remotionEntry() {
  return path.join(dirname, 'remotion', 'index.ts');
}

/**
 * This install's key for free-plan demos' clean picture, made once: castfy0
 * keeps that picture under it, for the export only (castfy0
 * src/generator/clean-vault.ts). Hex, 32 bytes.
 */
let cleanKeyHex = null;
async function cleanVideoKey() {
  if (cleanKeyHex) return cleanKeyHex;
  const file = path.join(app.getPath('userData'), 'clean-video.key');
  try {
    const saved = (await fs.readFile(file, 'utf8')).trim();
    if (/^[0-9a-f]{64}$/.test(saved)) return (cleanKeyHex = saved);
  } catch {
    // None yet.
  }
  const made = randomBytes(32).toString('hex');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${made}\n`, { encoding: 'utf8', mode: 0o600 });
  return (cleanKeyHex = made);
}

async function runExport(sessionId, spec = {}, onProgress) {
  const { exportRecording } = await loadExport();
  return exportRecording({
    cleanKey: Buffer.from(await cleanVideoKey(), 'hex'),
    sessionId,
    libraryRoot: libraryRoot(),
    entryPoint: remotionEntry(),
    // Background images and overlays live in the app's bundle, not the library.
    publicRoot: app.isPackaged
      ? path.join(dirname, 'dist-renderer')
      : path.join(dirname, 'public'),
    browsersPath: browsersPath(),
    onProgress,
    ...spec,
  });
}

/**
 * `electron . --export <sessionId>` renders one recording and exits — the same
 * path the UI uses, so the pipeline can be verified without a window.
 */

/**
 * `electron . --probe-timeline <sessionId>` opens a project, drives the
 * timeline from outside React, and reports what actually happens — clicking to
 * seek, and whether the playhead tracks during playback.
 */
if (process.argv.includes('--probe-timeline')) {
  app.whenReady().then(async () => {
    const id = argValue('--probe-timeline');
    registerAppProtocol();
    await initStores();

    win = new BrowserWindow({
      width: 1180,
      height: 780,
      show: true,
      webPreferences: { preload: path.join(dirname, 'preload.cjs') },
    });
    ui = win.webContents;
    win.webContents.on('console-message', (_e, level, message) => {
      if (level >= 2) console.error('[renderer]', message);
    });
    await win.loadURL(`castfy://app/index.html#/demo/${id}`);

    const evaluate = (script) => win.webContents.executeJavaScript(script).catch((e) => String(e));

    // Wait for the timeline to mount.
    const deadline = Date.now() + 25000;
    let found = false;
    while (Date.now() < deadline) {
      found = await evaluate('!!document.querySelector(\'[data-castfy="scrubber"]\')');
      if (found === true) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    console.log('scrubber present:', found);
    if (found !== true) {
      console.log('on screen:', await evaluate('document.body.innerText.slice(0,200)'));
      app.exit(1);
      return;
    }

    console.log('player state:', JSON.stringify(await evaluate(`(() => {
      const video = document.querySelector('video');
      const text = document.body.innerText;
      return {
        videoEl: !!video,
        videoSrc: video ? String(video.currentSrc || video.src).slice(0, 90) : null,
        readyState: video ? video.readyState : null,
        emptyState: text.includes('Nothing recorded yet'),
        canvas: !!document.querySelector('canvas'),
      };
    })()`)));

    console.log('geometry:', JSON.stringify(await evaluate(`(() => {
      const s = document.querySelector('[data-castfy="scrubber"]').getBoundingClientRect();
      const p = document.querySelector('[data-castfy="playhead"]');
      return { scrubber: { x: Math.round(s.x), w: Math.round(s.width), h: Math.round(s.height) },
               playheadLeft: p ? p.style.left : null };
    })()`)));

    // Click at 60% of the scrubber and see whether the playhead follows.
    const STATE_SCRIPT = `document.querySelector('[data-castfy-state]')?.dataset.castfyState ?? 'absent'`;
    console.log('timeline state:', await evaluate(STATE_SCRIPT));

    console.log('footer text:', await evaluate('document.body.innerText.replace(/\s+/g, " ").slice(0, 260)'));

    console.log('click result:', JSON.stringify(await evaluate(`(() => {
      const el = document.querySelector('[data-castfy="scrubber"]');
      const r = el.getBoundingClientRect();
      const x = r.left + r.width * 0.6;
      const y = r.top + r.height / 2;
      const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1 };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }));
      return { dispatched: true };
    })()`)));

    await new Promise((r) => setTimeout(r, 1200));
    console.log('after click:', JSON.stringify(await evaluate(`(() => {
      const p = document.querySelector('[data-castfy="playhead"]');
      const g = document.querySelector('[data-castfy="progress"]');
      return { playheadLeft: p ? p.style.left : null, progressWidth: g ? g.style.width : null };
    })()`)));

    // Start playback and sample the playhead.
    await evaluate(`(() => {
      const btns = [...document.querySelectorAll('button')];
      const play = btns.find((b) => /play/i.test(b.getAttribute('aria-label') || '') || b.querySelector('svg'));
      if (play) play.click();
      return true;
    })()`);

    const samples = [];
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 700));
      samples.push(await evaluate(STATE_SCRIPT));
    }
    console.log('playhead while playing:', samples.join(' -> '));

    app.exit(0);
  });
}

if (process.argv.includes('--recut')) {
  app.whenReady().then(async () => {
    const id = argValue('--recut');
    const cutsFile = argValue('--cuts');
    try {
      const cuts = JSON.parse(await fs.readFile(cutsFile, 'utf8'));
      const { recutSession } = await loadRecut();
      const result = await recutSession({
        sessionDir: path.join(libraryRoot(), id),
        entryPoint: mcpEntry(),
        cuts,
        onProgress: (m) => console.log(m),
      });
      console.log(JSON.stringify(result, null, 2));
      app.exit(0);
    } catch (err) {
      console.error('recut failed:', err?.message ?? err);
      app.exit(1);
    }
  });
}

if (process.argv.includes('--export')) {
  app.whenReady().then(async () => {
    const id = process.argv[process.argv.indexOf('--export') + 1];
    try {
      // --spec <file> supplies the same render spec the studio sends, so
      // compositing can be checked without the UI.
      const specFile = argValue('--spec');
      const spec = specFile ? JSON.parse(await fs.readFile(specFile, 'utf8')) : {};
      const result = await runExport(id, spec, (m) =>
        process.stdout.write(`\r${m}                    `)
      );
      process.stdout.write('\n');
      console.log(JSON.stringify(result, null, 2));
      app.exit(0);
    } catch (err) {
      console.error('export failed:', err?.message ?? err);
      app.exit(1);
    }
  });
}

async function initStores() {
  runs = new RunStore(path.join(app.getPath('userData'), 'runs.json'));
  await runs.load();
  runs.reconcileOnStartup();

  projects = new ProjectStore(path.join(app.getPath('userData'), 'projects.json'));
  await projects.load();

  settings = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'));
  await settings.load();

  const shipped = await shippedConfig();
  analytics = new Analytics({
    app,
    file: path.join(app.getPath('userData'), 'analytics.json'),
    key: process.env.CASTFY_POSTHOG_KEY ?? shipped.posthogKey,
    host: process.env.CASTFY_POSTHOG_HOST ?? shipped.posthogHost,
    enabled: () => settings.state.analytics !== false,
  });
  const launch = await analytics.load();

  account = new Account({
    file: path.join(app.getPath('userData'), 'account.json'),
    webUrl: await webUrl(),
    convexUrl: await convexUrl(),
    // castfy0 finds it through CASTFY0_OUTPUT_DIR, which every registration
    // of it already carries (castfy0 src/session/entitlement.ts).
    recorderKeyFile: path.join(libraryRoot(), RECORDER_KEY_FILE),
    onChange: (state) => {
      trackAccount(state);
      ui?.send('account:changed', state);
    },
    onSignIn: (progress) => ui?.send('account:signInProgress', progress),
  });
  await account.load();
  // Where the account starts, so the first sign-in after launch counts as a
  // change: load() does not call onChange, and without this the first
  // sign-in of a new install read as the starting state and sent no
  // signed_in at all.
  wasSignedIn = account.state().status === 'signed-in';
  // Already signed in from an earlier launch: events are the account's.
  analytics.identify(account.state().user);
  analytics.capture('app_opened', { first_launch: launch.firstLaunch });
  if (launch.previousVersion && launch.previousVersion !== app.getVersion()) {
    analytics.capture('app_updated', { from_version: launch.previousVersion });
  }

  // Recordings started straight from Claude Code never went through New Demo,
  // so give them a project or they would never show up in the library.
  const { sessions } = await scanLibrary();
  projects.adopt(sessions);
}

app.whenReady().then(async () => {
  if (
    process.argv.includes('--scan') ||
    process.argv.includes('--export') ||
    process.argv.includes('--recut') ||
    process.argv.includes('--probe-timeline')
  ) {
    return;
  }

  // Before anything looks for an agent CLI: a Dock-launched Mac app otherwise
  // cannot see ~/.local/bin or Homebrew.
  await adoptLoginShellPath();
  // A run that ended with a crash left its window's details behind.
  await removeHostFile();

  registerAppProtocol();
  await fs.mkdir(libraryRoot(), { recursive: true }).catch(() => {});
  await initStores();
  createWindow();
  watchLibrary();
  updater.start();

  app.on('activate', () => {
    if (!win) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

/** Exports rendering right now; a restart to update waits for them. */
let exporting = 0;

/** Updates from castfy.app/updates (updater.js). */
const updater = new Updater({
  app,
  ipcMain,
  send: (channel, payload) => ui?.send(channel, payload),
  isBusy: () => (running ? 'recording' : exporting > 0 ? 'exporting' : null),
});

/** Why a run failed, as one word for analytics (demo_failed's reason). */
function failureReason({ error, explained, nothingRecorded }) {
  if (error) return 'could_not_start';
  if (explained?.needsLogin) return 'agent_signed_out';
  if (explained?.limitReached !== undefined) return 'no_plan';
  if (explained?.usageLimit) return 'agent_usage_limit';
  if (nothingRecorded) return 'nothing_recorded';
  return 'agent_error';
}

/** Signing in or out, as analytics sees it (see analytics.js). */
let wasSignedIn = null;
function trackAccount(state) {
  const signedIn = state?.status === 'signed-in';
  if (signedIn === wasSignedIn) return;
  const first = wasSignedIn === null;
  wasSignedIn = signedIn;
  if (signedIn) {
    analytics?.identify(state.user);
    if (!first) analytics?.capture('signed_in');
  } else if (!first) {
    analytics?.capture('signed_out');
    analytics?.reset();
  }
}

ipcMain.handle('library:list', scanLibrary);
ipcMain.handle('library:get', (_e, id) => getSession(id));
ipcMain.handle('runs:list', () => runs.state.runs);

// --- projects ---------------------------------------------------------------

/** A project plus the recording it points at, if it has one yet. */
async function hydrate(project) {
  const session = project.sessionId ? await getSession(project.sessionId) : null;
  return { ...project, session };
}

ipcMain.handle('projects:list', async () => {
  const list = projects.list();
  return Promise.all(list.map(hydrate));
});
ipcMain.handle('projects:get', async (_e, id) => {
  const project = projects.get(id);
  return project ? hydrate(project) : null;
});
ipcMain.handle('projects:create', (_e, title) => projects.create({ title: String(title ?? '') }));
ipcMain.handle('projects:rename', (_e, id, title) => {
  const project = projects.rename(id, String(title ?? ''));
  ui?.send('library:changed');
  return project;
});
ipcMain.handle('projects:saveCuts', (_e, id, cuts) => projects.setCuts(id, cuts));
ipcMain.handle('projects:saveEditor', (_e, id, editor) => projects.setEditor(id, editor));
ipcMain.handle('media:saveZoomOff', async (_e, sessionId, offMs) => {
  const dir = resolveWithin(libraryRoot(), sessionId);
  return dir ? saveZoomOff(dir, offMs) : null;
});
ipcMain.handle('media:addZoom', async (_e, sessionId, atMs) => {
  const dir = resolveWithin(libraryRoot(), sessionId);
  return dir ? addZoom(dir, atMs) : null;
});
/**
 * Deletes a project. Its recording goes to the system Trash, not straight off
 * the disk, so a mistaken delete can still be undone from there.
 */
ipcMain.handle('projects:remove', async (_e, id) => {
  const project = projects.remove(id);
  if (!project) return false;
  const sessionId = project.sessionId;
  if (sessionId && !projects.usesSession(sessionId)) {
    const dir = resolveWithin(libraryRoot(), sessionId);
    if (dir && dir !== libraryRoot()) {
      await shell
        .trashItem(dir)
        .catch((err) => console.error('[castfy] could not move the recording to the Trash:', err.message));
    }
  }
  ui?.send('library:changed');
  return true;
});

/**
 * Backfills demo-source.mp4 for a recording made before the packager wrote one.
 * Returns the media URL when it is ready so the editor can switch to it, or
 * null to stay on the raw capture.
 */
ipcMain.handle('media:ensureSource', async (_e, sessionId) => {
  const root = libraryRoot();
  const dir = resolveWithin(root, sessionId);
  if (!dir) return null;

  const produced = await ensureSourceVideo({ sessionDir: dir, entryPoint: mcpEntry() });
  if (!produced) return null;

  return `castfy://app/${MEDIA_PREFIX}${encodeURIComponent(sessionId)}/${encodeURIComponent(
    path.basename(produced)
  )}`;
});

ipcMain.handle('export:recut', async (_e, sessionId, cuts) => {
  const root = libraryRoot();
  const dir = resolveWithin(root, sessionId);
  if (!dir) return { ok: false, error: 'Unknown recording.' };
  try {
    const { recutSession } = await loadRecut();
    const result = await recutSession({
      sessionDir: dir,
      entryPoint: mcpEntry(),
      cuts,
      onProgress: (message) => ui?.send('export:progress', { sessionId, message }),
    });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
});

/** The most of an agent's output kept with its recording, from the end. */
const AGENT_OUTPUT_MAX = 200_000;

/**
 * Keeps what the agent printed with the recording it made (agent-output.txt),
 * so a problem report can show what the agent said and why it stopped.
 */
async function saveAgentOutput(dir, { label, code, stdout, stderr }, name = 'agent-output.txt') {
  const tail = (text) =>
    text.length > AGENT_OUTPUT_MAX ? `…${text.slice(-AGENT_OUTPUT_MAX)}` : text;
  const body = [
    `${label}, exit ${code}`,
    '',
    '--- stdout ---',
    tail(stdout),
    '',
    '--- stderr ---',
    tail(stderr),
    '',
  ].join('\n');
  await fs.writeFile(path.join(dir, name), body, 'utf8');
}

/** The last run's agent output, in Castfy's own folder; see settle in demo:run. */
const LAST_RUN_OUTPUT = 'last-run-output.txt';
/** The MCP config a Claude Code run gets castfy0 from; see writeRunMcpConfig. */
const RUN_MCP_CONFIG = 'castfy0-run-mcp.json';

/** The end of what an agent said, short enough to show under an error. */
function lastWords(text) {
  const words = String(text ?? '').trim();
  return words.length > 400 ? `…${words.slice(-400)}` : words;
}

/**
 * Whether a recording may start, by the account's plan: none without one.
 * castfy0 checks again when it starts (and spends the demo); this only saves
 * an agent run that would be refused.
 */
async function recordingBlocked() {
  if (account?.state().status !== 'signed-in') return null;
  try {
    const me = await account.plan();
    rememberPlan(me);
    const limit = me?.limits?.demos;
    if (typeof limit !== 'number' || me.usage?.remaining !== 0) return null;
    analytics?.capture('demo_blocked', { limit });
    return {
      ok: false,
      limitReached: true,
      limit,
      error: noPlanMessage(limit),
    };
  } catch {
    // Offline or the backend is down: castfy0 asks again when it starts.
    return null;
  }
}

/**
 * Whether this export may run, by the account's plan: billing.beginExport
 * spends one of the free demos, unless this recording was exported before.
 *
 * Signed out (only possible in development, which can skip sign-in), there is
 * no account to count against. Offline, the export goes ahead: someone
 * without a connection should not lose their work to a check, and the next
 * export online counts as usual.
 */
async function exportAllowance(sessionId) {
  if (account?.state().status !== 'signed-in') return { allowed: true };
  // Offline: watermarked unless the account was last seen on a paid or beta
  // plan, so going offline is not a way around the free plan's watermark.
  const offline = { allowed: true, watermark: lastPlanKey !== 'lifetime' && lastPlanKey !== 'beta' };
  try {
    return (await account.beginExport(sessionId)) ?? offline;
  } catch (error) {
    if (error instanceof TypeError) return offline;
    throw error;
  }
}

/** The plan the backend last answered with (billing.me), for offline exports. */
let lastPlanKey = null;
function rememberPlan(me) {
  if (me?.plan?.key) lastPlanKey = me.plan.key;
}

ipcMain.handle('export:render', async (_e, sessionId, spec) => {
  try {
    const allowance = await exportAllowance(sessionId);
    if (!allowance.allowed) {
      analytics?.capture('export_blocked', { limit: allowance.limit });
      return {
        ok: false,
        limitReached: true,
        limit: allowance.limit,
        error: noPlanMessage(allowance.limit),
      };
    }
    exporting += 1;
    const startedAt = Date.now();
    try {
      // The plan decides the watermark, not the window: spec cannot turn it off.
      const exportSpec = { ...(spec ?? {}), watermark: allowance.watermark === true };
      const result = await runExport(sessionId, exportSpec, (message) =>
        ui?.send('export:progress', { sessionId, message })
      );
      const renderS = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      // What a slow export needs explained: the machine, and how fast it went.
      analytics?.capture('export_finished', {
        render_s: renderS,
        width: result.width,
        height: result.height,
        frames: result.durationInFrames,
        video_s: Math.round(result.durationInFrames / 30),
        fps: Math.round((result.durationInFrames / renderS) * 10) / 10,
        workers: result.concurrency,
        cores: os.availableParallelism?.() ?? os.cpus().length,
        ram_gb: Math.round(os.totalmem() / 1024 ** 3),
        cpu: os.cpus()[0]?.model?.trim() ?? null,
      });
      return { ok: true, ...result };
    } finally {
      exporting -= 1;
    }
  } catch (err) {
    analytics?.capture('export_failed');
    return { ok: false, error: err?.message ?? String(err) };
  }
});
/** A demo title as a file name: no path separators or characters a disk refuses. */
function videoFileName(title) {
  const name = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${name || 'Castfy demo'}.mp4`;
}

/**
 * Saves a copy of a recording's export where the user chooses. The export
 * itself stays in the recording's folder, where each export replaced the
 * last; a saved copy is the user's to keep and name.
 */
ipcMain.handle('export:saveAs', async (_e, sessionId, title) => {
  const dir = resolveWithin(libraryRoot(), sessionId);
  const source = dir && path.join(dir, 'demo-export.mp4');
  if (!(source && (await exists(source)))) return { ok: false, error: 'Export the video first.' };
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Save video',
    defaultPath: path.join(app.getPath('downloads'), videoFileName(title)),
    filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  try {
    await fs.copyFile(source, filePath);
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
  shell.showItemInFolder(filePath);
  return { ok: true, path: filePath };
});
ipcMain.handle('library:reveal', (_e, dir) => {
  const root = libraryRoot();
  const abs = path.resolve(dir);
  if (abs === root || abs.startsWith(root + path.sep)) shell.openPath(abs);
});

// --- connect -----------------------------------------------------------------

ipcMain.handle('clients:detect', async () => ({
  mcpEntry: mcpEntry(),
  mcpEntryExists: await fs
    .access(mcpEntry())
    .then(() => true)
    .catch(() => false),
  outputDir: libraryRoot(),
  clients: await detectClients(
    expectedRegistration(),
    new Set((await detectAgents()).filter((a) => a.drivable).map((a) => a.id))
  ),
}));

ipcMain.handle('clients:disconnect', (_e, id) => disconnectClient(id));

/** Only https, and only to the outside browser — never a window we control. */
/** What the app is and where it runs: the version line in Settings, and problem reports. */
function appInfo() {
  return {
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    electron: process.versions.electron,
  };
}

ipcMain.handle('app:info', () => appInfo());

/**
 * Saves a problem report to Downloads and shows it in the folder: a recording
 * (the one given, else the newest), its agent output, recent runs and
 * settings, and report.json with the app, OS, agent and plan.
 */
ipcMain.handle('support:report', async (_e, sessionId) => {
  try {
    const root = libraryRoot();
    let id = typeof sessionId === 'string' ? sessionId : null;
    if (!id) {
      const { sessions } = await scanLibrary();
      id = sessions[0]?.id ?? null;
    }
    const sessionDir = id ? resolveWithin(root, id) : null;
    const plan = await account?.plan().catch(() => null);
    const file = await buildReport({
      sessionDir,
      userData: app.getPath('userData'),
      outDir: app.getPath('downloads'),
      info: {
        ...appInfo(),
        agent: await pickAgent(settings.state.activeAgent),
        account: account?.state().user?.email ?? null,
        plan: plan?.plan ?? null,
      },
    });
    shell.showItemInFolder(file);
    return { ok: true, path: file };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});

ipcMain.handle('shell:open', (_e, url) => {
  if (typeof url === 'string' && url.startsWith('https://')) shell.openExternal(url);
});

ipcMain.handle('account:get', () => account?.state() ?? { status: 'signed-out', user: null });
ipcMain.handle('account:signIn', async () => {
  try {
    return { ok: true, ...(await account.startSignIn()) };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('account:reopenBrowser', () => account?.reopenBrowser());
ipcMain.handle('account:cancelSignIn', () => account?.cancelSignIn());
ipcMain.handle('account:signOut', () => account?.signOut());
ipcMain.handle('account:sessions', async () => {
  try {
    return { ok: true, sessions: await account.listSessions() };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('billing:plan', async () => {
  try {
    const plan = await account.plan();
    rememberPlan(plan);
    return { ok: true, plan };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('billing:checkout', async (_e, slug) => {
  try {
    await account.checkout(slug);
    analytics?.capture('checkout_started', { from: 'app', product: slug });
    return { ok: true };
  } catch (error) {
    analytics?.capture('checkout_failed', { from: 'app', product: slug });
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('billing:redeemBetaCode', async (_e, code) => {
  try {
    const result = (await account.redeemBetaCode(code)) ?? { ok: false, error: 'Sign in first.' };
    // Whether it worked, never the code itself.
    analytics?.capture(result.ok ? 'beta_code_redeemed' : 'beta_code_failed');
    return result;
  } catch (error) {
    analytics?.capture('beta_code_failed');
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('billing:portal', async () => {
  try {
    await account.portal();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('account:revokeSession', async (_e, id) => {
  try {
    await account.revokeSession(id);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});

ipcMain.handle('agents:list', async () => ({
  agents: await detectAgents(),
  activeAgent: await pickAgent(settings.state.activeAgent),
}));

ipcMain.handle('settings:get', () => settings.state);
ipcMain.handle('settings:set', async (_e, patch) => {
  // The plan step of onboarding, answered once (onboarding/choose-plan.tsx).
  const planAnswered = patch?.planChosen === true && !settings.state.planChosen;
  await settings.set(patch ?? {});
  if (planAnswered) {
    analytics?.capture('plan_step_finished');
  }
  return settings.state;
});

/** OpenCode's model ids, as its own CLI lists them ("provider/model"). */
const OPENCODE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*\/\S+$/;
let openCodeModels = null;

/**
 * The models an agent can run with, beyond the fixed list the renderer
 * knows. OpenCode's depend on which providers the user connected, so its own
 * `opencode models` is asked, once per launch.
 */
ipcMain.handle('agents:models', async (_e, id) => {
  if (id !== 'opencode') return [];
  if (openCodeModels) return openCodeModels;
  const command = await buildCommand('opencode');
  if (!command) return [];
  const launch = agentSpawn(command.binary, ['models']);
  const out = await new Promise((resolve) => {
    let text = '';
    const child = spawn(launch.file, launch.args, {
      shell: launch.shell,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: agentEnv('opencode', process.env),
    });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.stdout.on('data', (d) => {
      text += d.toString();
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(text);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
  });
  const models = out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => OPENCODE_MODEL_ID.test(l));
  if (models.length > 0) openCodeModels = models;
  return models;
});

ipcMain.handle('agents:select', async (_e, id) => {
  await settings.set({ activeAgent: id });
  return settings.state.activeAgent;
});

ipcMain.handle('clients:connect', async (_e, id) => {
  const result = await connectClient(id, expectedRegistration());
  analytics?.capture(result?.ok ? 'agent_connected' : 'agent_connect_failed', { agent: id });
  return result;
});

// --- recorder setup ------------------------------------------------------------

/** Whether the recording browser is downloaded; the first-run gate asks this. */
ipcMain.handle('setup:browsers', () =>
  browserStatus({ mcpEntry: mcpEntry(), browsersPath: browsersPath() })
);

ipcMain.handle('setup:installBrowsers', async () => {
  const startedAt = Date.now();
  const result = await installBrowsers({
    mcpEntry: mcpEntry(),
    browsersPath: browsersPath(),
    onProgress: (progress) => ui?.send('setup:progress', progress),
  });
  // The recorder download is an onboarding step people can get stuck on.
  analytics?.capture(result?.ok ? 'recorder_ready' : 'recorder_setup_failed', {
    setup_s: Math.round((Date.now() - startedAt) / 1000),
  });
  return result;
});

// --- new demo ----------------------------------------------------------------

/**
 * The request handed to whichever agent the user drives. This is the prompt
 * surface for Mode B: the app does not run the loop, it only states the job
 * well enough that any MCP-capable client can do it.
 */
/** Longest change request and step list a new take passes on. */
const MAX_CHANGE_CHARS = 2000;
const MAX_PREVIOUS_STEPS = 60;

/**
 * For a new take of a demo recorded before: the last take's steps and the
 * change the user asked for. Empty when this is a first recording.
 */
function changeLines({ change, previousSteps }) {
  const request = String(change ?? '').trim().slice(0, MAX_CHANGE_CHARS);
  if (!request) return [];
  const steps = (Array.isArray(previousSteps) ? previousSteps : [])
    .map((s) => String(s).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, MAX_PREVIOUS_STEPS);
  return [
    '',
    'This is a new take of a demo you recorded before.',
    ...(steps.length > 0
      ? ['The last take did these steps:', ...steps.map((s, i) => `${i + 1}. ${s}`)]
      : []),
    '',
    'The user wants this changed:',
    request,
    '',
    'Record the whole flow again from the start, with castfy0_start. Keep what',
    'worked in the last take, and apply the change exactly where it asks.',
  ];
}

function composePrompt({ url, goal, voice, change, previousSteps }) {
  return [
    'Record a product demo video using the castfy0 tools.',
    '',
    `Target URL: ${url}`,
    `Goal: ${goal}`,
    ...changeLines({ change, previousSteps }),
    '',
    'Start with castfy0_start, drive the flow with the castfy0 action tools, and',
    'always finish with castfy0_end so the video gets packaged. Do not pass',
    'outputDir — the Castfy app sets it for you.',
    '',
    'If the site asks for something only the user has (a one-time code, a',
    'verification code from email or SMS, a password), call castfy0_ask_user and',
    'wait for the answer. Never guess a code, and never ask for it in chat: the',
    'user answers in the Castfy app. Type it with castfy0_fill using the valueEnv',
    'it returns and secret: true.',
    ...(edgeVoice(voice)
      ? [
          '',
          'This demo gets a spoken voiceover, and the video waits for every word. Before',
          'castfy0_end, call castfy0_narration_plan and write a short, engaging script that',
          "follows the plan's style and each beat's maxWords, then hand it over with",
          'castfy0_set_narration. Do not pass tts to castfy0_end; Castfy picks the voice.',
        ]
      : ['', 'This demo has no voiceover: do not pass tts to castfy0_end.']),
  ].join('\n');
}

let running = null;
/** Set when the user stops the run, so its exit reads as stopped, not failed. */
let stoppedByUser = false;

/** Follows castfy0's progress files; created by watchLibrary(). */
let progressTail = null;

/**
 * The recording a run produced, out of every folder it created.
 *
 * One run can create several: an agent that starts on a typo'd URL and then
 * calls castfy0_start again leaves an empty first folder behind. Taking the
 * first one linked the project to that empty folder — no steps, no video.
 * The newest finished recording (steps.json, written by castfy0_end) is the
 * one the agent meant. Null when none finished: a run whose recorder failed
 * recorded nothing, and linking its empty folder would push a project's good
 * take aside for it.
 */
async function pickRunRecording(sessionIds) {
  const root = libraryRoot();
  for (const id of [...sessionIds].reverse()) {
    if (await exists(path.join(root, id, 'steps.json'))) return id;
  }
  return null;
}

ipcMain.handle('demo:compose', (_e, input) => composePrompt(input));

/** The user records their own screen; see manual-recording.js. */
registerManualRecording({
  electron: { app, BrowserWindow, desktopCapturer, ipcMain, screen, systemPreferences, globalShortcut },
  dirname,
  libraryRoot,
  mcpEntry,
  // Through `projects` as it is when called: it is replaced once the app is ready.
  projects: {
    get: (id) => projects.get(id),
    linkSession: (id, sessionId) => projects.linkSession(id, sessionId),
    setEditor: (id, editor) => projects.setEditor(id, editor),
  },
  getWin: () => win,
  send: (channel, payload) => ui?.send(channel, payload),
  isBusy: () => Boolean(running),
  blocked: recordingBlocked,
  analytics: { capture: (...args) => analytics?.capture(...args) },
});

/** Opens the agent's own login in a terminal; see agent-auth.js. */
ipcMain.handle('agent:login', async (_e, agentId) => {
  const id = agentId ?? (await pickAgent(settings.state.activeAgent));
  const command = id ? await buildCommand(id, {}) : null;
  if (!command) return { ok: false, error: 'That agent is not installed.' };
  return openLogin(id, command.binary);
});

/** Whether the agent is signed in: true, false, or null when it cannot tell. */
ipcMain.handle('agent:signedIn', async (_e, agentId) => {
  const id = agentId ?? (await pickAgent(settings.state.activeAgent));
  const command = id ? await buildCommand(id, {}) : null;
  if (!command) return null;
  return signedIn(id, command.binary, agentEnv(id, process.env));
});

ipcMain.handle('demo:copy', (_e, input) => {
  clipboard.writeText(composePrompt(input));
  return true;
});

/** castfy_edit's server: edit-mcp.mjs beside main.js, run like castfy0. */
function editServer(editFile) {
  const launch = mcpLaunch({ packaged: app.isPackaged, execPath: process.execPath });
  return {
    command: launch.command,
    entry: path.join(dirname, 'edit-mcp.mjs'),
    env: { ...launch.env, CASTFY_EDIT_FILE: editFile },
  };
}

/** The MCP config a Claude Code edit run gets castfy_edit from, and only it. */
async function writeEditMcpConfig(file, editFile) {
  const srv = editServer(editFile);
  const body = { mcpServers: { castfy_edit: { type: 'stdio', command: srv.command, args: [srv.entry], env: srv.env } } };
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  return file;
}

/** What an OpenCode edit run gets on top of the user's config. */
function openCodeEditConfig(editFile) {
  const srv = editServer(editFile);
  return {
    mcp: { castfy_edit: { type: 'local', command: [srv.command, srv.entry], environment: srv.env, enabled: true } },
    permission: { 'castfy_edit_*': 'allow' },
  };
}

/** The edit file an edit run's castfy_edit server reads and writes (edit-mcp.mjs). */
const EDIT_FILE = 'agent-edit.json';
/** The MCP config a Claude Code edit run gets castfy_edit from. */
const EDIT_MCP_CONFIG = 'castfy-edit-run-mcp.json';

/** The finished video's file, as the studio plays it (src/lib/projects.ts bestVideo). */
const RESULT_FILES = ['demo-with-audio-clean.mp4', 'demo-with-audio.mp4', 'demo-clean.webm', 'demo.webm', 'demo.mp4'];

/**
 * What an edit run works on: the finished video, its length and size, the
 * clips and voice lines with their times, and the project's blur boxes. Times
 * are only given when they are in the finished video's own clock, which is
 * so for the segment recorder's demo.mp4.
 */
async function writeEditFile(project, session) {
  const dir = path.join(libraryRoot(), session.id);
  let file = null;
  for (const name of RESULT_FILES) {
    if (await exists(path.join(dir, name))) {
      file = name;
      break;
    }
  }
  if (!file) throw new Error('This demo has no finished video to edit yet.');
  const video = path.join(dir, file);
  const meta = await getVideoMetadata(video);
  const timed = file === 'demo.mp4';
  const timeline = session.timeline ?? {};
  const edit = {
    video,
    durationMs: Math.round((meta.durationInSeconds ?? 0) * 1000),
    width: meta.width,
    height: meta.height,
    steps: timed
      ? (timeline.clips ?? []).map((c, i) => ({
          n: i + 1,
          label: c.label,
          from_s: Math.round(c.startMs) / 1000,
          to_s: Math.round(c.endMs) / 1000,
        }))
      : (session.steps ?? []).map((st, i) => ({ n: i + 1, action: st.action, description: st.description })),
    narration: timed
      ? (timeline.narration ?? []).map((n) => ({
          from_s: Math.round(n.startMs) / 1000,
          to_s: Math.round(n.endMs) / 1000,
          text: n.text,
        }))
      : [],
    blurs: Array.isArray(project.editor?.blurs) ? project.editor.blurs : [],
  };
  const target = path.join(dir, EDIT_FILE);
  await fs.writeFile(target, `${JSON.stringify(edit, null, 2)}\n`);
  return target;
}

/** The prompt for an edit run: change the finished video, never record again. */
function composeEditPrompt(request) {
  return [
    'Edit a finished product demo video with the castfy_edit tools. Do not record anything.',
    '',
    `What to change: ${request}`,
    '',
    'Start with video_info. Then use look to find what to change and where it is on each',
    'screen, zooming in with region to read small text. To hide something, add a blur box',
    'per screen with blur_add: when the page scrolls, zooms or changes layout the thing',
    'moves, so cover each layout with its own box, overlapping a little in time at the change,',
    'and pad boxes a little beyond the text. Then run check over the whole stretch at 0.25s',
    'steps and fix any frame where something readable shows outside a box.',
    'Keep the boxes the user already has unless asked to change them.',
    'Finish with one short sentence on what you changed.',
  ].join('\n');
}

ipcMain.handle('demo:run', async (_e, input) => {
  if (running) return { ok: false, error: 'A demo is already running.' };
  /** A change to the finished video, made with castfy_edit, instead of a new take. */
  const editing = input?.mode === 'edit';

  // Whichever agent the user chose in onboarding, falling back to any that is
  // installed so an uninstall does not permanently break the Run button.
  const agentId = await pickAgent(input.agentId ?? settings.state.activeAgent);
  if (!agentId) {
    return {
      ok: false,
      error: 'No agent CLI found. Install Claude Code, Codex or the Cursor CLI.',
    };
  }

  // No plan: say so before the agent spends any of the user's
  // subscription on a run castfy0 would refuse.
  // An edit run works on a project's finished video, with castfy_edit only.
  let editProject = null;
  let editSession = null;
  let editFile = null;
  if (editing) {
    if (!['claude-code', 'opencode'].includes(agentId)) {
      return { ok: false, error: 'Editing a finished demo works with Claude Code and OpenCode for now.' };
    }
    editProject = projects.get(input.projectId);
    editSession = editProject?.sessionId ? await getSession(editProject.sessionId) : null;
    if (!editSession) return { ok: false, error: 'This project has no recording to edit.' };
    try {
      editFile = await writeEditFile(editProject, editSession);
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  if (!editing) {
    const blocked = await recordingBlocked();
    if (blocked) return blocked;

    // Without the browser the agent would start, connect, and fail on its first
    // castfy0_start — a minute in. Saying so up front is kinder.
    const browsers = await browserStatus({ mcpEntry: mcpEntry(), browsersPath: browsersPath() });
    if (!browsers.ready) {
      return { ok: false, error: 'The recording browser is not installed yet. Finish setup first.' };
    }

    // castfy0 asks the backend before it records, with the key kept next to
    // the library; if making it failed earlier (offline), try again now.
    await account?.ensureRecorderKey().catch(() => {});
  }

  const prompt = editing ? composeEditPrompt(input.change ?? input.goal ?? '') : composePrompt(input);
  // Claude Code gets castfy0 (or castfy_edit) straight from this file (see writeRunMcpConfig).
  const mcpConfig =
    agentId !== 'claude-code'
      ? null
      : editing
        ? await writeEditMcpConfig(path.join(app.getPath('userData'), EDIT_MCP_CONFIG), editFile).catch(() => null)
        : await writeRunMcpConfig(
            path.join(app.getPath('userData'), RUN_MCP_CONFIG),
            expectedRegistration()
          ).catch(() => null);
  const model = modelFor(settings.state, agentId);
  const command = await buildCommand(agentId, {
    allowUnsandboxed: Boolean(settings.state.allowUnsandboxed),
    mcpConfig,
    model,
    allowedTools: editing ? 'mcp__castfy_edit' : 'mcp__castfy0',
  });
  if (!command) return { ok: false, error: `${agentId} is no longer installed.` };

  const env = agentEnv(agentId, {
    ...process.env,
    CASTFY0_OUTPUT_DIR: libraryRoot(),
    PLAYWRIGHT_BROWSERS_PATH: browsersPath(),
    // Always in the background: the studio shows it live (Browser view), and
    // a window of its own only got in the way of the app.
    CASTFY0_BROWSER_WINDOW: 'hidden',
    // The app's own run: castfy0 keeps a free-plan demo's clean picture for
    // the export, which draws the watermark where zoom cannot crop it.
    CASTFY0_HOST_APP: 'castfy',
    // Where a free-plan demo's clean picture is kept for the export.
    CASTFY0_CLEAN_KEY: await cleanVideoKey(),
  });
  delete env.CASTFY0_HOST_CDP;
  delete env.CASTFY0_HOST_PAGE;
  if (agentId === 'opencode') {
    // castfy0 for this run only, on top of the user's own OpenCode config
    // (and of any inline config they already set).
    let own = {};
    try {
      own = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {};
    } catch {
      own = {};
    }
    const ours = editing ? openCodeEditConfig(editFile) : openCodeRunConfig(expectedRegistration());
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      ...own,
      mcp: { ...(own.mcp ?? {}), ...ours.mcp },
      permission:
        typeof own.permission === 'object' && own.permission
          ? { ...own.permission, ...ours.permission }
          : ours.permission,
    });
  }

  // A signed-out agent fails a minute in with an exit code; asking first means
  // the user gets a Sign in button instead.
  if ((await signedIn(agentId, command.binary, env)) === false) {
    return {
      ok: false,
      error: `${command.label} is not signed in.`,
      needsLogin: agentId,
    };
  }

  const send = (channel, payload) => ui?.send(channel, payload);

  // The browser castfy0 records in: a view inside Castfy's window, shown in
  // the studio. Without the DevTools endpoint castfy0 launches its own browser.
  const endpoint = editing ? null : await devtoolsEndpoint(app.getPath('userData'));
  closeRecording();
  recording = endpoint
    ? await openRecordingWindow({
        host: win,
        runId: Date.now().toString(36),
        viewport: { width: 1280, height: 720 },
        visible: false,
      })
    : null;
  if (recording) {
    // The studio shows it live and passes the user's clicks and keys to it.
    send('recording:state', { viewport: { width: 1280, height: 720 } });
    env.CASTFY0_HOST_CDP = endpoint;
    env.CASTFY0_HOST_PAGE = recording.marker;
  }
  if (!editing) {
    await writeHostFile({ endpoint: recording ? endpoint : null, marker: recording?.marker, voice: input.voice });
  }

  // A .cmd shim runs through the shell, with its paths quoted (agentSpawn).
  const launch = agentSpawn(command.binary, command.args);
  running = spawn(launch.file, launch.args, {
    shell: launch.shell,
    // Its own process group outside Windows, so Cancel can stop the browser too.
    ...spawnOptionsForRun(),
    // stdin is a pipe because the prompt goes through it. Passing it as an
    // argument meant cmd.exe re-split a multi-line prompt into separate
    // arguments, and Codex rejected the run before it began.
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });

  // Written and closed immediately: agents wait on stdin and will not start
  // until it ends.
  running.stdin.write(prompt);
  running.stdin.end();

  // Opened here and closed on exit, so a folder that appears in between can be
  // attributed to this run and a crash leaves a record instead of a folder that
  // reads as "recording" forever.
  const run = runs.start({
    url: input.url ?? editSession?.startUrl ?? '',
    goal: editing ? `Edit: ${input.change ?? ''}` : input.goal,
    projectId: input.projectId ?? null,
  });
  analytics?.capture(editing ? 'demo_edit_started' : 'demo_started', {
    agent: agentId,
    voice: Boolean(input.voice),
    model: model ?? 'default',
  });

  /**
   * Re-reads the run's progress files every second, alongside the watcher.
   * File-change notifications are not guaranteed on every platform and file
   * system, and the live panel must not depend on them; reading an unchanged
   * file costs one stat. Stopped in settle().
   */
  const progressPoll = setInterval(() => {
    const root = libraryRoot();
    for (const id of runs.active?.sessionIds ?? []) {
      progressTail?.read(path.join(root, id, PROGRESS_FILE));
    }
  }, 1000);

  let stderr = '';
  let stdout = '';
  /**
   * The Agent view's thread. Claude Code's stream-json is read as it comes
   * and not kept whole: its tool results carry screenshots, and a long run's
   * raw output runs to tens of megabytes.
   */
  const agentStream =
    command.stream === 'claude'
      ? new ClaudeStream()
      : command.stream === 'opencode'
        ? new OpenCodeStream({ model })
        : new TextStream();
  /** JSON events, read as they come and not kept whole (see above). */
  const structured = !(agentStream instanceof TextStream);
  /**
   * A model error the agent only logged (OpenCode: a used-up free tier, a
   * rejected key). OpenCode keeps waiting after one, so the run is stopped
   * and this is what the user is told.
   */
  let agentFailure = null;
  /** An edit joins the demo's earlier thread: its ids are made its own. */
  const ownIds = (events) => (editing ? events.map((e) => ({ ...e, id: `${run.id}:${e.id}` })) : events);
  const sendAgent = (events, reset = false) => {
    if (reset || events.length > 0) send('demo:agent', { runId: run.id, reset, events: ownIds(events) });
  };
  const prompt0 = {
    kind: 'prompt',
    id: 'prompt',
    t: Date.now(),
    text: editing
      ? (input.change ?? '')
      : [input.goal, input.change ? `Change: ${input.change}` : null].filter(Boolean).join('\n\n'),
    url: editing ? undefined : input.url,
  };
  // An edit carries on the demo's own thread, as the next message in it.
  sendAgent([prompt0], !editing);
  /** What readResult, failure explanations and the problem report read. */
  const agentOutput = () => {
    if (agentStream instanceof ClaudeStream) {
      return `${agentStream.text}${agentStream.result ? JSON.stringify(agentStream.result) : ''}`;
    }
    if (agentStream instanceof OpenCodeStream) return `${agentStream.text}${agentStream.lastText}`;
    return stdout;
  };
  const settle = async (code, failure) => {
    const error = failure ?? agentFailure;
    sendAgent(agentStream.end());
    stdout = agentOutput();
    running = null;
    closeRecording();
    await removeHostFile();
    clearInterval(progressPoll);
    // One last read, so lines written just before the agent exited still land.
    await Promise.all(
      (runs.active?.sessionIds ?? []).map((id) =>
        progressTail?.read(path.join(libraryRoot(), id, PROGRESS_FILE))
      )
    );

    // An agent that reports a result object (Claude Code) said its last words
    // in it; that is what the log shows and what a failure is explained from.
    const result =
      agentStream instanceof OpenCodeStream
        ? agentStream.result()
        : (command.readResult?.(stdout) ?? null);
    if (result?.text) send('demo:log', `${result.text}\n`);
    const said = result ? result.text : stdout;

    if (editing) {
      await settleEdit({ code, error, result, said });
      return;
    }

    // Agents explain themselves on stdout as often as stderr.
    const explained =
      code === 0 && !error && !result?.isError
        ? (runs.active?.sessionIds ?? []).length > 0
          ? null
          : explainCastfyRefusal(said)
        : explainAgentFailure({ code, stdout: said, stderr });
    const cancelled = stoppedByUser;
    stoppedByUser = false;
    // Linking below is what turns a project the user typed a title for into a
    // playable demo. See pickRunRecording for which folder that is.
    const sessionId = await pickRunRecording(runs.active?.sessionIds ?? []);
    // An agent can end "successfully" without ever recording (no castfy0
    // tools, or it gave up): say so, with its own last words, rather than
    // drop back to an empty studio as if nothing had been asked.
    const nothingRecorded =
      !cancelled && !sessionId && !error && !explained
        ? {
            message: 'The agent finished without recording anything.',
            hint: lastWords(said) || null,
          }
        : null;
    const message = error ?? explained?.message ?? nothingRecorded?.message ?? null;

    runs.finish({ code, error: message });
    // What happened, as a category: never the error text, which can hold a
    // URL or a path from the user's machine.
    analytics?.capture(cancelled ? 'demo_cancelled' : message ? 'demo_failed' : 'demo_finished', {
      agent: agentId,
      duration_s: Math.round((Date.now() - run.startedAt) / 1000),
      ...(message && !cancelled
        ? {
            reason: failureReason({ error, explained, nothingRecorded }),
          }
        : {}),
    });
    if (run.projectId && sessionId) projects.linkSession(run.projectId, sessionId);
    const limit = agentStream instanceof ClaudeStream ? agentStream.limit() : null;
    if (sessionId && result?.usage) {
      await saveRunUsage(path.join(libraryRoot(), sessionId), { ...result.usage, limit }).catch(() => {});
    }
    // Kept with the recording, and always as the last run's output too: a
    // run that recorded nothing has no folder, and its output is what a
    // problem report needs most (report.js).
    const output = { label: command.label, code, stdout, stderr };
    const keptIn = sessionId ?? runs.state.runs.find((r) => r.id === run.id)?.sessionIds.at(-1);
    if (keptIn) {
      await saveAgentOutput(path.join(libraryRoot(), keptIn), output).catch(() => {});
    }
    await saveAgentOutput(app.getPath('userData'), output, LAST_RUN_OUTPUT).catch(() => {});
    if (keptIn) {
      await saveAgentLog(path.join(libraryRoot(), keptIn), [prompt0, ...agentStream.all()]).catch(() => {});
    }

    send('demo:done', {
      cancelled,
      code,
      error: message,
      hint: explained?.hint ?? nothingRecorded?.hint ?? null,
      needsLogin: explained?.needsLogin ? agentId : null,
      limitReached: explained?.limitReached ?? null,
      runId: run.id,
      projectId: run.projectId,
      sessionId,
    });
  };

  /**
   * The end of an edit run: the agent's blur boxes become the project's, the
   * thread gets this run appended, and the studio is told the edit is done.
   */
  const settleEdit = async ({ code, error, result, said }) => {
    const cancelled = stoppedByUser;
    stoppedByUser = false;
    const dir = path.join(libraryRoot(), editSession.id);
    let message = error ?? null;
    if (!message && !cancelled && (code !== 0 || result?.isError)) {
      message = explainAgentFailure({ code, stdout: said, stderr })?.message ?? 'The edit did not finish.';
    }
    try {
      const edit = JSON.parse(await fs.readFile(editFile, 'utf8'));
      const project = projects.get(editProject.id);
      if (project && Array.isArray(edit.blurs)) {
        projects.setEditor(project.id, { ...(project.editor ?? {}), blurs: edit.blurs });
      }
    } catch {
      message ??= 'Castfy could not read the edit.';
    }
    runs.finish({ code, error: message });
    analytics?.capture(cancelled ? 'demo_edit_cancelled' : message ? 'demo_edit_failed' : 'demo_edit_finished', {
      agent: agentId,
      duration_s: Math.round((Date.now() - run.startedAt) / 1000),
    });
    const earlier = (await readAgentLog(dir)) ?? [];
    await saveAgentLog(dir, [...earlier, ...ownIds([prompt0, ...agentStream.all()])]).catch(() => {});
    await saveAgentOutput(app.getPath('userData'), { label: command.label, code, stdout, stderr }, LAST_RUN_OUTPUT).catch(
      () => {}
    );
    ui?.send('library:changed');
    send('demo:done', {
      cancelled,
      code,
      error: message,
      hint: null,
      edited: true,
      runId: run.id,
      projectId: run.projectId,
      sessionId: editSession.id,
    });
  };

  send('demo:log', `$ ${command.label} — ${editing ? 'editing the demo' : 'starting recording'}…\n\n`);
  running.stdout.on('data', (d) => {
    const chunk = d.toString();
    sendAgent(agentStream.push(chunk));
    if (structured) return;
    stdout += chunk;
    // A result object is shown once it is whole, as its message; see settle.
    if (!command.readResult) send('demo:log', chunk);
  });
  running.stderr.on('data', (d) => {
    stderr += d.toString();
    send('demo:log', d.toString());
    if (agentStream instanceof OpenCodeStream && !agentFailure) {
      const failed = stderr.match(OPENCODE_MODEL_ERROR);
      if (failed) {
        agentFailure = readableOpenCodeError(failed[1]);
        sendAgent(agentStream.fail(agentFailure));
        // It would wait forever: give its own exit a moment, then stop it.
        setTimeout(() => {
          if (running) killRunTree(running, spawn);
        }, 3000);
      }
    }
  });
  running.on('close', (code) => settle(code));
  running.on('error', (err) => settle(-1, err.message));

  return { ok: true, agentId, runId: run.id };
});

/** A recording's saved Agent view thread, or null for one made before it existed. */
ipcMain.handle('demo:agentLog', async (_e, sessionId) => {
  if (typeof sessionId !== 'string') return null;
  const dir = resolveWithin(libraryRoot(), sessionId);
  if (!dir || dir === libraryRoot()) return null;
  return readAgentLog(dir);
});

/** OpenCode's log line for a failed model call: `message="stream error" ... error.error="…"`. */
const OPENCODE_MODEL_ERROR = /level=ERROR[^\n]*message="stream error"[^\n]*?error\.error="([^"\n]*)/;

/** "AI_APICallError: Free usage limit reached. …" -> the part a person reads. */
function readableOpenCodeError(text) {
  const message = text.replace(/^[A-Za-z_]+Error:\s*/, '').trim();
  return `OpenCode's model returned an error: ${message || 'no details'}`;
}

/** castfy0_ask_user names its questions with Date.now() in base 36. */
const INPUT_ID = /^[a-z0-9]{1,16}$/;

/**
 * The user's answer to a question the recorder asked (a sign-in code, say),
 * or null when they cancelled. castfy0 waits for this file in the recording's
 * folder; it is written whole (temp file, then rename) so the engine never
 * reads half of it, and the engine deletes it once read.
 */
ipcMain.handle('demo:answer', async (_e, sessionId, id, value) => {
  if (typeof sessionId !== 'string' || typeof id !== 'string' || !INPUT_ID.test(id)) {
    return false;
  }
  const dir = resolveWithin(libraryRoot(), sessionId);
  if (!dir || dir === libraryRoot()) return false;
  const body = typeof value === 'string' ? { value } : { cancelled: true };
  const file = path.join(dir, `input-${id}.json`);
  const temp = `${file}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(body));
    await fs.rename(temp, file);
    return true;
  } catch (err) {
    console.error('[castfy] could not hand over the answer:', err.message);
    return false;
  }
});

ipcMain.handle('demo:cancel', () => {
  if (!running) return false;
  stoppedByUser = true;
  // The whole tree: claude spawns the MCP, which spawns Chromium and ffmpeg.
  // Signalling the parent alone orphans the browser.
  killRunTree(running, spawn);
  return true;
});

// A run is its own process group, so quitting would otherwise leave it going.
app.on('before-quit', () => {
  // Whatever is still waiting goes now; quitting does not wait for it.
  analytics?.flush();
  recording?.close();
  removeHostFile();
  if (running) killRunTree(running, spawn);
});
