import type { AgentEvent } from "@/features/app/demo/agent-thread/types";
import type { PlanKey, PlanLimits, ProductSlug } from '@castfy/plans';
import type { ZoomTrack } from '../../remotion/zoom';
export type SessionStatus = 'complete' | 'recording' | 'failed' | 'abandoned';

export type VideoVariant = 'audioClean' | 'audio' | 'clean' | 'source' | 'raw';

export interface SessionSummary {
  totalSteps: number;
  successCount: number;
  failureCount: number;
  totalDuration: number;
  excludedSteps: number;
}

/** A run's turns, time and tokens, as the agent reported them. */
export interface RunUsage {
  agent: string;
  turns: number | null;
  durationMs: number | null;
  models: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The agent's own price at API rates. */
  costUsd?: number | null;
  /** Share of a Claude subscription's 5-hour limit, when the agent reported it. */
  limit?: { used: number; now: number; resetsAt: number | null } | null;
}

export interface Session {
  id: string;
  dir: string;
  title: string;
  status: SessionStatus;
  videos: Partial<Record<VideoVariant, string>>;
  mtime: number;
  startUrl?: string;
  startedAt?: string;
  completedAt?: string;
  summary?: SessionSummary;
  stepCount?: number;
  guide?: boolean;
  /** First step screenshot, used as the project cover. */
  thumb?: string;
  /** What the agent's run used, when the agent reports it (run-usage.js). */
  usage?: RunUsage;
  /** Recorded by the user on their own screen, not by an agent (manual-recording.js). */
  manual?: boolean;
  error?: string;
  /** Detail view only. */
  steps?: Array<{
    id: number;
    action: string;
    description: string;
    duration: number;
    success?: boolean;
    error?: string;
  }>;
  guideText?: string | null;
  /** Everything the timeline draws. */
  timeline?: Timeline;
}

export interface Library {
  root: string;
  sessions: Session[];
  missing: boolean;
}

export interface ClientInstall {
  /** Whether this client has a CLI at all. False means GUI-only by design. */
  cli: boolean;
  /** Copyable install command, when the client has one. */
  command?: string;
  url: string;
  note: string;
}

export interface ClientRow {
  id: string;
  label: string;
  file: string;
  status: string;
  entryPath?: string;
  install: ClientInstall | null;
}

export interface Detection {
  mcpEntry: string;
  mcpEntryExists: boolean;
  outputDir: string;
  clients: ClientRow[];
}

export interface AgentRow {
  id: string;
  label: string;
  /** Absolute path to its CLI, or null when not installed. */
  binary: string | null;
  /** Whether Castfy can start a run with it, as opposed to only registering it. */
  drivable: boolean;
}

export interface AppSettings {
  activeAgent: string | null;
  /** Lets Codex run tools unattended, at the cost of its sandbox. */
  allowUnsandboxed: boolean;
  /** The onboarding plan step was answered; it is shown once. */
  planChosen: boolean;
  /**
   * The voiceover chosen last: an Edge voice, null for none, undefined when
   * never chosen (or chosen before it was kept here).
   */
  voice?: string | null;
  /** Sends usage events (analytics.js); on unless turned off. */
  analytics?: boolean;
  /** The model each agent runs with (its --model); absent or null for its own default. */
  agentModels?: Record<string, string | null>;
}

/** The updater's state (updater.js): ready means downloaded, waiting for a restart. */
export interface UpdateState {
  status: "idle" | "checking" | "downloading" | "ready" | "error";
  version: string | null;
  percent: number;
  error: string | null;
}

export interface AppInfo {
  version: string;
  platform: string;
  arch: string;
  osRelease: string;
  electron: string;
}

/** The account's plan, limits and usage: billing.me in packages/backend. */
export interface AccountPlan {
  plan: {
    key: PlanKey;
    name: string;
    /** On the beta plan: the tester's code, and when the beta ends (ms), if set. */
    betaCode: string | null;
    betaEndsAt: number | null;
  };
  limits: PlanLimits;
  /** Whether Buy works for this account, and in Dodo's test mode. Absent from older backends. */
  checkout?: { open: boolean; testMode: boolean };
  usage: { demos: number; remaining: number | null };
}

export interface Run {
  id: string;
  url: string;
  goal: string;
  status: 'running' | 'finished' | 'failed';
  startedAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  error: string | null;
  sessionIds: string[];
}

export interface CutRange {
  startMs: number;
  endMs: number;
  reason?: string;
  stepIds?: number[];
}

export interface TimelineStep {
  id: number;
  action: string;
  description: string;
  startMs: number;
  durationMs: number;
  excluded: boolean;
  failed: boolean;
}

export interface Timeline {
  totalDurationMs: number;
  /** The engine's original proposal, preserved across edits. */
  aiCuts: CutRange[];
  /** What the clean video on disk was rendered from. */
  appliedCuts: CutRange[];
  steps: TimelineStep[];
  narration: Array<{ stepId: number; startMs: number; endMs: number; text: string }>;
  /** Clicks and hovers auto-zoom follows; absent for older recordings. */
  zoom?: ZoomTrack | null;
  /** The clips of a segment recording, in video time; empty for older ones. */
  clips?: Array<{ id: number; label: string; startMs: number; endMs: number }>;
}

export interface Project {
  id: string;
  title: string;
  sessionId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Saved look of this project; null until the editor is touched. */
  editor: unknown | null;
  /** Pending cut edit; null means the engine's cuts stand. */
  cuts: CutRange[] | null;
  /** The recording this project points at, once it has one. */
  session: Session | null;
}

export interface DemoInput {
  url: string;
  goal: string;
  /** Links the resulting recording back to the project it was started from. */
  projectId?: string | null;
  /** Overrides the saved choice for this run. */
  agentId?: string | null;
  /** The voiceover's Edge voice ("en-US-AriaNeural"); none when absent. */
  voice?: string | null;
  /**
   * A new take of a demo recorded before: what to change, in the user's
   * words. The agent records the whole flow again with it applied.
   */
  change?: string | null;
  /** The last take's steps, so the new take can keep what worked. */
  previousSteps?: string[] | null;
  /**
   * 'edit': change the finished video (blur boxes for now) instead of
   * recording a new take. Needs projectId and change.
   */
  mode?: 'edit';
}

/** Where a screen recording is (manual-recording.js). */
export type ManualState =
  | { status: "countdown" | "recording" | "processing" | "cancelled"; projectId: string | null }
  | {
      status: "done";
      projectId: string | null;
      sessionId: string;
      /** False when clicks could not be logged (no Accessibility on macOS): no auto-zoom. */
      inputLog: boolean;
    }
  | { status: "error"; projectId: string | null; error: string | null };

/** Whether the browser the recorder and exporter run on is downloaded. */
export interface BrowserStatus {
  ready: boolean;
  /** Browser folders still to download, when not ready. */
  missing?: string[];
  error?: string;
  browsersPath?: string;
}

export interface AccountUser {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

export type AccountState =
  | { status: 'signed-in'; user: AccountUser }
  | { status: 'signed-out'; user: null };

/** One signed-in device or browser, as the Sessions page lists it. */
export interface AccountSession {
  id: string;
  /** This app's own session. */
  current: boolean;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
}

/** Where a browser sign-in stands, pushed while the app polls for approval. */
export type SignInProgress =
  | { status: 'waiting'; userCode: string; verificationUrl: string }
  | { status: 'done' }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'error'; message: string };

export interface SetupProgress {
  /** Across every download, 0–100. */
  percent: number;
  label: string;
}

/** One line of castfy0's progress.jsonl. Unknown types are ignored. */
export type ProgressEvent =
  | { type: 'session'; t: string; sessionId: string; title: string; url: string }
  | {
      type: 'step';
      t: string;
      id: number;
      action: string;
      description: string;
      success: boolean;
      error?: string;
      excluded?: boolean;
    }
  | { type: 'stage'; t: string; key: string; label: string }
  | { type: 'done'; t: string; outputDir: string }
  | { type: 'error'; t: string; message: string }
  /** The recorder is waiting on the user for a code it cannot know. */
  | { type: 'input'; t: string; id: string; question: string; kind: InputKind }
  | { type: 'input-done'; t: string; id: string; answered: boolean };

/** code and secret are typed masked; text is shown as typed. */
export type InputKind = 'code' | 'secret' | 'text';

export interface CastfyBridge {
  list(): Promise<Library>;
  get(id: string): Promise<Session | null>;
  runs(): Promise<Run[]>;

  projects(): Promise<Project[]>;
  project(id: string): Promise<Project | null>;
  createProject(title: string): Promise<Project>;
  renameProject(id: string, title: string): Promise<Project | null>;
  removeProject(id: string): Promise<boolean>;
  saveEditor(id: string, editor: unknown): Promise<Project | null>;
  saveCuts(id: string, cuts: CutRange[] | null): Promise<Project | null>;
  /** Saves which zooms the user removed (by their events' video times); returns the track now. */
  saveZoomOff(sessionId: string, offMs: number[]): Promise<ZoomTrack | null>;
  /** Adds a zoom at a time of the finished video. */
  addZoom?(sessionId: string, atMs: number): Promise<ZoomTrack | null>;
  recut(
    sessionId: string,
    cuts: CutRange[]
  ): Promise<{
    ok: boolean;
    error?: string;
    cleanDurationMs?: number;
    narrationStale?: boolean;
  }>;
  /**
   * Transcodes the raw capture to a seek-friendly editing source if one is not
   * already there, resolving to its media URL. Null means the recording has no
   * raw footage, or the transcode failed and the raw file should be used.
   */
  ensureSource(sessionId: string): Promise<string | null>;

  render(
    sessionId: string,
    spec?: Record<string, unknown>
  ): Promise<{
    ok: boolean;
    error?: string;
    outputLocation?: string;
    /** The free demos are used up: the export did not run. */
    limitReached?: boolean;
    limit?: number;
  }>;
  /** Asks where to save a copy of the recording's export, and saves it there. */
  saveExport(
    sessionId: string,
    title: string
  ): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>;
  onExportProgress(cb: (p: { sessionId: string; message?: string }) => void): () => void;
  reveal(dir: string): Promise<void>;
  onChange(cb: () => void): () => void;

  detect(): Promise<Detection>;
  connect(id: string): Promise<{ ok: boolean; file: string; backedUp: boolean }>;
  disconnect(id: string): Promise<{ ok: boolean; changed: boolean; file: string }>;
  openExternal(url: string): Promise<void>;
  agents(): Promise<{ agents: AgentRow[]; activeAgent: string | null }>;
  selectAgent(id: string): Promise<string | null>;
  /** Models the agent can run with beyond the built-in list (OpenCode's own list). */
  agentModels?(id: string): Promise<string[]>;
  settings(): Promise<AppSettings>;
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings>;

  /** The app's version and the OS it runs on. */
  appInfo(): Promise<AppInfo>;

  /** Updates: the current state, a check now, and a restart into a ready one. */
  updateState(): Promise<UpdateState>;
  checkForUpdate(): Promise<UpdateState>;
  /** Refused while recording or exporting (reason says which). */
  installUpdate(): Promise<{ ok: boolean; reason?: string }>;
  onUpdateState(cb: (state: UpdateState) => void): () => void;
  /**
   * Saves a problem report (a zip) to Downloads and shows it in the folder:
   * the given recording, or the newest one.
   */
  report(sessionId?: string | null): Promise<{ ok: boolean; path?: string; error?: string }>;

  account(): Promise<AccountState>;
  /** Opens the browser on /device and starts waiting for approval. */
  signIn(): Promise<
    | { ok: true; userCode: string; verificationUrl: string }
    | { ok: false; error: string }
  >;
  reopenSignIn(): Promise<void>;
  cancelSignIn(): Promise<void>;
  signOut(): Promise<AccountState>;
  sessions(): Promise<
    { ok: true; sessions: AccountSession[] } | { ok: false; error: string }
  >;
  revokeSession(id: string): Promise<{ ok: boolean; error?: string }>;
  /** Null plan when signed out. */
  plan(): Promise<
    { ok: true; plan: AccountPlan | null } | { ok: false; error: string }
  >;
  /** Opens Dodo Payments checkout for the paid tier in the browser. */
  checkout(slug: ProductSlug): Promise<{ ok: boolean; error?: string }>;
  /** Redeems a tester's beta code for this account. */
  redeemBetaCode(code: string): Promise<{ ok: boolean; error?: string }>;
  /** Opens Dodo Payments' customer portal (receipts, refunds) in the browser. */
  billingPortal(): Promise<{ ok: boolean; error?: string }>;
  onAccountChange(cb: (state: AccountState) => void): () => void;
  onSignInProgress(cb: (progress: SignInProgress) => void): () => void;

  browserStatus(): Promise<BrowserStatus>;
  installBrowsers(): Promise<{ ok: boolean; error?: string }>;
  onSetupProgress(cb: (p: SetupProgress) => void): () => void;

  compose(input: DemoInput): Promise<string>;
  copyPrompt(input: DemoInput): Promise<boolean>;
  run(
    input: DemoInput
  ): Promise<{
    ok: boolean;
    error?: string;
    bin?: string;
    runId?: string;
    needsLogin?: string;
    /** The free demos are used up: the limit, for the buy prompt. */
    limitReached?: boolean;
    limit?: number;
  }>;
  /** Opens the agent's own login in a terminal. */
  login(agentId?: string | null): Promise<{ ok: boolean; error?: string; command?: string }>;
  /** Whether the agent is signed in; null when it cannot tell. */
  signedIn(agentId?: string | null): Promise<boolean | null>;
  cancel(): Promise<boolean>;
  /** Answers the recorder's question; a null value cancels it. */
  answerInput(sessionId: string, id: string, value: string | null): Promise<boolean>;
  onLog(cb: (chunk: string) => void): () => void;
  /** The agent's messages and tool calls as they happen; reset starts a new run. */
  onAgent?(cb: (p: { runId: string; reset: boolean; events: AgentEvent[] }) => void): () => void;
  /** A recording's saved thread; null when it was made before threads were kept. */
  agentLog?(sessionId: string): Promise<AgentEvent[] | null>;
  /**
   * Castfy steps aside and each display shows "Record this screen"; choosing
   * one starts the countdown, then the floating bar takes over.
   */
  manualPick?(input: { projectId: string | null }): Promise<{
    ok: boolean;
    error?: string;
    limitReached?: boolean;
    limit?: number;
  }>;
  manualStop?(): Promise<boolean>;
  onManualState?(cb: (state: ManualState) => void): () => void;
  /** Live events from the recording being made, as castfy0 writes them. */
  onProgress(cb: (p: { sessionId: string; events: ProgressEvent[] }) => void): () => void;
  /** The recording browser, while a run has one open; null once it closes. */
  onRecordingState(cb: (state: RecordingState | null) => void): () => void;
  /** Passes a mouse or keyboard event to the recording browser. */
  recordingInput(event: RecordingInput): void;
  onDone(
    cb: (r: {
      code: number;
      error?: string;
      /** Why it happened, when it is something the user can act on. */
      hint?: string | null;
      /** The user stopped the run. */
      cancelled?: boolean;
      runId?: string;
      /** The recording this run produced, once it has one. */
      sessionId?: string | null;
      /** An edit run: the project's finished video was changed, not re-recorded. */
      edited?: boolean;
      projectId?: string | null;
      /** castfy0 refused: the free demos are used up (the limit). */
      limitReached?: number | null;
    }) => void
  ): () => void;
}

/** The browser a run records in (recording-window.js). */
export interface RecordingState {
  viewport: { width: number; height: number };
}

/** An Electron input event, in the recorded page's CSS pixels. */
export interface RecordingInput {
  button?: "left" | "middle" | "right";
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  keyCode?: string;
  modifiers?: string[];
  type: "mouseDown" | "mouseUp" | "mouseMove" | "mouseWheel" | "keyDown" | "keyUp" | "char";
  x?: number;
  y?: number;
}

declare global {
  interface Window {
    castfy: CastfyBridge;
  }
}

export const bridge = window.castfy;
