import { setLive } from './live-view';
import { useEffect, useState } from 'react';
import { bridge } from './bridge';
import type { ProgressEvent, Session } from './bridge';
import type { FunctionRef } from './local-api';

/**
 * A Convex-shaped client backed by the local filesystem.
 *
 * The dashboard talks to its backend through `getConvexClient().query(...)` and
 * `useConvexQuery(...)`. Reproducing that surface — rather than rewriting every
 * component — is what let the UI port over unchanged. Underneath there is no
 * database: reads are a directory scan, writes are IPC to the main process, and
 * the "subscription" is the file watcher.
 */

type Args = Record<string, unknown>;

export interface JobRow {
  _id: string;
  createdAt: number;
  error?: string;
  finishedAt?: number;
  promptGoal: string;
  startedAt?: number;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  url?: string;
  videos?: Record<string, string>;
}

/** Session states map onto the job vocabulary the components already speak. */
const STATUS: Record<Session['status'], JobRow['status']> = {
  complete: 'completed',
  recording: 'running',
  failed: 'failed',
  abandoned: 'cancelled',
};

function toJob(session: Session): JobRow {
  return {
    _id: session.id,
    createdAt: session.startedAt ? Date.parse(session.startedAt) : session.mtime,
    error: session.error,
    finishedAt: session.completedAt ? Date.parse(session.completedAt) : undefined,
    promptGoal: session.title,
    startedAt: session.startedAt ? Date.parse(session.startedAt) : undefined,
    status: STATUS[session.status],
    url: session.startUrl,
    videos: session.videos as Record<string, string>,
  };
}

/**
 * Convex's generated client resolves a return type per function reference. There
 * is no codegen here, so these mirror its call-site looseness — the components
 * already narrow what they get back.
 */
// biome-ignore lint/suspicious/noExplicitAny: matches the generated client's shape
async function query<T = any>(ref: FunctionRef, args: Args): Promise<T> {
  switch (ref) {
    case 'jobs.list': {
      const library = await bridge.list();
      const limit = typeof args.limit === 'number' ? args.limit : library.sessions.length;
      return library.sessions.slice(0, limit).map(toJob) as T;
    }
    case 'jobs.get': {
      // The run being recorded has no session folder of its own yet: answer
      // for it here, or a panel reopened mid-run takes it for a stale id.
      if (args.jobId && args.jobId === run.id) {
        return { _id: run.id, status: run.finished ? 'completed' : 'running' } as T;
      }
      const session = await bridge.get(String(args.jobId));
      return (session ? toJob(session) : null) as T;
    }
    case 'projects.list':
      return (await bridge.projects()) as T;
    case 'projects.get':
      return (await bridge.project(String(args.id))) as T;
    default:
      throw new Error(`Unsupported local query: ${ref}`);
  }
}

// biome-ignore lint/suspicious/noExplicitAny: matches the generated client's shape
async function mutation<T = any>(ref: FunctionRef, args: Args): Promise<T> {
  switch (ref) {
    case 'jobs.enqueue': {
      startRunLog();
      const result = await bridge.run({
        url: String(args.url ?? ''),
        goal: String(args.promptGoal ?? ''),
        projectId: args.projectId ? String(args.projectId) : null,
        agentId: args.provider ? String(args.provider) : null,
        voice: args.voice ? String(args.voice) : null,
        change: args.change ? String(args.change) : null,
        previousSteps: Array.isArray(args.previousSteps)
          ? args.previousSteps.map(String)
          : null,
        ...(args.mode === 'edit' ? { mode: 'edit' as const } : {}),
      });
      if (!result.ok) {
        if (result.limitReached) showRunLimit(result.limit ?? null);
        throw new Error(result.error ?? 'Could not start the recording.');
      }
      run.id = result.runId ?? null;
      // The caller treats this as a job id to follow; the run id is the only
      // handle that exists before the engine creates its session folder.
      return (result.runId ?? '') as T;
    }
    case 'jobs.cancel':
      return bridge.cancel() as Promise<T>;
    case 'projects.create':
      return (await bridge.createProject(String(args.title ?? ''))) as T;
    case 'projects.rename':
      return (await bridge.renameProject(String(args.id), String(args.title ?? ''))) as T;
    case 'projects.remove':
      return (await bridge.removeProject(String(args.id))) as T;
    default:
      throw new Error(`Unsupported local mutation: ${ref}`);
  }
}

interface LocalEvent {
  seq: number;
  type: string;
  message?: string;
  data?: unknown;
}

/**
 * The run being recorded and everything it has reported, kept for the life of
 * the app. Each studio panel used to collect events only while it was open,
 * so leaving the studio mid-run and coming back lost every step before the
 * return, and a finished run's steps were gone altogether.
 */
const run: { id: string | null; finished: boolean; events: LocalEvent[] } = {
  id: null,
  finished: false,
  events: [],
};
const runListeners = new Set<(events: LocalEvent[]) => void>();

function startRunLog(): void {
  run.id = null;
  run.finished = false;
  run.events = [];
}

function pushRunEvent(type: string, message?: string, data?: unknown): void {
  run.events.push({ seq: run.events.length + 1, type, message, data });
  if (type === 'completed' || type === 'error') run.finished = true;
  const events = [...run.events];
  for (const listener of runListeners) listener(events);
}

/**
 * Rebuilds the event stream the agent sidebar expects out of the run's stdout.
 * Events accumulate and are re-delivered in full on every update, because the
 * consumer de-duplicates by `seq` and expects an append-only log. A panel that
 * subscribes mid-run gets the whole log so far.
 */
function subscribeToEvents(onChange: (events: LocalEvent[]) => void): () => void {
  runListeners.add(onChange);
  if (run.events.length > 0) onChange([...run.events]);
  return () => {
    runListeners.delete(onChange);
  };
}

/** The app-wide listeners that fill the run log; see `run`. */
function listenToRuns(): void {
  const push = pushRunEvent;

  bridge.onLog((chunk) => {
    for (const line of chunk.split('\n')) {
      const text = line.trim();
      if (text) push('status', text);
    }
  });

  /**
   * castfy0's own record of the run, line by line as it happens. This is what
   * makes the sidebar live: the agent's stdout is empty until it exits.
   *
   * Follows the newest recording the run starts. An agent that begins on a
   * typo'd URL calls castfy0_start again, and the second recording is the real
   * one — pinning to the first showed nothing from it. Starting over clears the
   * list, so steps from the abandoned attempt do not mix in.
   */
  let liveSessionId: string | null = null;
  bridge.onProgress(({ sessionId, events: incoming }) => {
    for (const event of incoming) {
      if (event.type === 'session' && sessionId !== liveSessionId) {
        if (liveSessionId) push('reset', 'The agent started the recording again');
        liveSessionId = sessionId;
        setLive({ sessionId, step: null });
      }
      if (sessionId !== liveSessionId) continue;
      if (event.type === 'step' && event.success) setLive({ step: event.description });
      if (event.type === 'done' || event.type === 'error') setLive({ sessionId: null, step: null });
      dispatchProgress(event, push, sessionId);
    }
  });

  bridge.onDone(async ({ code, error, hint, sessionId, cancelled, limitReached, edited }) => {
    if (limitReached) showRunLimit(limitReached);
    setLive({ sessionId: null, step: null });
    const recorded = liveSessionId;
    liveSessionId = null;
    if (cancelled) {
      push('error', edited ? 'You stopped the edit.' : 'You stopped the recording.');
      return;
    }
    if (code !== 0 || error) {
      // The agent's own words, plus context when we recognised the situation.
      push(
        'error',
        [error, hint].filter(Boolean).join(' ') ||
          (edited ? `The edit failed (exit ${code}).` : `The recording failed (exit ${code}).`)
      );
      return;
    }

    // Use the session this run actually produced rather than guessing at the
    // newest one — two runs close together would otherwise cross wires.
    // The main process picks the run's finished recording; the live one is the
    // fallback when it could not.
    const payload = await finishedRecording(sessionId ?? recorded);
    if (!payload) {
      push('error', 'The run finished but its recording could not be found.');
      return;
    }
    push('completed', edited ? 'Edit applied.' : 'Recording complete.', payload);
  });
}

/**
 * What the sidebar shows for a finished recording: its videos and its steps.
 * Null when there is no such recording.
 */
export async function finishedRecording(sessionId: string | null | undefined) {
  const session = sessionId ? await bridge.get(sessionId).catch(() => null) : null;
  if (!session) return null;
  const job = toJob(session);
  // The agent's actions only become readable when the packager writes
  // steps.json at castfy0_end, so the timeline fills in here. Without this
  // the sidebar sits on "Waiting for first action" after a successful run.
  return {
    ...job,
    // steps.json records success as a boolean; the timeline branches on a
    // "status" string, so an unmapped step renders as neither.
    steps: (session.steps ?? []).map((step) => ({
      action: step.action,
      description: step.description,
      status: step.success === false ? 'error' : 'success',
      error: step.error,
    })),
    videoUrl: job.videos?.audioClean ?? job.videos?.clean ?? job.videos?.raw,
    usage: session.usage,
  };
}

if (bridge) listenToRuns();

/** Turns one progress line into the event the sidebar already understands. */
function dispatchProgress(
  event: ProgressEvent,
  push: (type: string, message?: string, data?: unknown) => void,
  sessionId: string
): void {
  switch (event.type) {
    case 'session':
      push('status', 'Recording started');
      break;
    case 'step':
      push('step', undefined, {
        id: event.id,
        t: event.t,
        action: event.action,
        description: event.description,
        status: event.success ? 'success' : 'error',
        error: event.error,
        excluded: event.excluded,
      });
      break;
    case 'stage':
      push('status', event.label);
      push('stage', undefined, { key: event.key, label: event.label });
      break;
    case 'done':
      push('status', 'Opening the recording…');
      break;
    case 'error':
      push('status', `Packaging failed: ${event.message}`);
      break;
    case 'input':
      push('status', 'Waiting for you');
      push('input', undefined, {
        sessionId,
        id: event.id,
        question: event.question,
        kind: event.kind,
      });
      break;
    case 'input-done':
      push('status', event.answered ? 'Got it, carrying on' : 'Carrying on without it');
      push('input-done', undefined, { id: event.id, answered: event.answered });
      break;
    default:
      // A newer castfy0 may write event types this build does not know.
      break;
  }
}

function onUpdate(
  ref: FunctionRef,
  args: Args,
  callback: (value: never) => void
): () => void {
  if (ref === 'jobs.events') {
    return subscribeToEvents(callback as unknown as (e: LocalEvent[]) => void);
  }

  let active = true;
  const load = () => {
    query(ref, args)
      .then((value) => {
        if (active) callback(value as never);
      })
      .catch((error) => console.error('Local query failed:', error));
  };

  load();
  const offChange = bridge.onChange(load);

  return () => {
    active = false;
    offChange();
  };
}

const client = { query, mutation, onUpdate };

export function getConvexClient() {
  return client;
}

/**
 * Same contract as the dashboard's useConvexQuery: `undefined` until the first
 * result lands, and a re-render whenever the underlying data changes.
 */
export function useConvexQuery<T>(ref: FunctionRef, args: Args): T | undefined {
  const [data, setData] = useState<T>();
  // Re-subscribe on argument *values*, not on a fresh object literal per render.
  const argsKey = JSON.stringify(args);

  useEffect(() => {
    return onUpdate(ref, JSON.parse(argsKey) as Args, (value) => setData(value as T));
  }, [ref, argsKey]);

  return data;
}

/** The event the demo page opens the buy prompt on (demo/header.tsx). */
export const RUN_LIMIT_EVENT = 'castfy:run-limit';

/** A run was refused because the free demos are used up. */
function showRunLimit(limit: number | null) {
  window.dispatchEvent(new CustomEvent(RUN_LIMIT_EVENT, { detail: limit }));
}
