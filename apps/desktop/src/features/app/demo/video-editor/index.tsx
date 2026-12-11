"use client";
import type { PlayerRef } from "@remotion/player";
import { useCallback, useEffect, useRef, useState } from "react";
import { videoFrameSize } from "@/lib/frame-size";
import { useBackgroundStore } from "@/lib/store";
import { editingSource, isSegmentRecording } from "@/lib/projects";
import { useStudioProject, useStudioSource } from "../use-project";
import { nextPlayablePosition, useCuts } from "../use-cuts";
import { CutBar } from "./cut-bar";
import { RemotionPlayer } from "../remotion/player";
import { BlurLayer } from "../blur/layer";
import { useBlurTool } from "../blur/tool";
import { EditorFooter } from "./footer";
import StudioTimelines from "./timelines";
import { useLive, useRecordingBrowser } from "@/lib/live-view";
import { useAgentLog } from "../agent-thread/agent-log";
import { AgentThread } from "../agent-thread/agent-thread";
import { LiveStage } from "../agent-thread/live-stage";
import { useStageView } from "../agent-thread/stage-view";
import { AgentTab } from "../sidebar/agent";
import { ResultCard } from "../agent-thread/result-card";

const SKIP_SECONDS = 10;
const FPS = 30;
export default function AppVideoEditor() {
  const { selectedAspectRatio, customDimensions, frame, zoomTrack } =
    useBackgroundStore();
  /**
   * Defaults to "result": the AI's clean cut, with narration — the thing that
   * gets exported, so what you watch is what you ship.
   *
   * "edit" plays the raw recording and steps over cuts. It works, but stays
   * opt-in until cut editing is finished, because cut ranges are measured in
   * raw-footage time and the clean variant is a different length.
   */
  const [chosenMode, setMode] = useState<"edit" | "result">("result");
  const { project, slug } = useStudioProject();
  /** Cut editing would strip a segment recording's voice, zoom and cursor. */
  const canEditCuts = !isSegmentRecording(project?.session);
  const mode = canEditCuts ? chosenMode : "result";
  // The only place that decides which video plays.
  const source = useStudioSource(project, mode);
  const cutsApi = useCuts(project, slug);
  const timeline = project?.session?.timeline;
  const previewCuts = mode === "edit";
  // Blur boxes are timed in the finished video: editable over it only.
  useEffect(() => {
    useBlurTool.getState().set({
      onResult: mode === "result",
      ...(mode === "result" ? {} : { drawing: false, selectedId: null }),
    });
  }, [mode]);
  /**
   * Whether the video playing is the one the tracks are measured on. In edit
   * mode it always is; in result mode only when the result is that same file,
   * as a segment recording's demo.mp4 is.
   */
  const tracksFit =
    mode === "edit" ||
    (source !== null && source === editingSource(project?.session));

  // The preview's shape is the export's, "Fit window" included.
  const frameSize = videoFrameSize({
    selectedAspectRatio,
    customDimensions,
    frame,
    videoAspect: zoomTrack
      ? zoomTrack.viewport.width / zoomTrack.viewport.height
      : 16 / 9,
  });
  const ratioValue = frameSize.width / frameSize.height;
  const [durationInFrames, setDurationInFrames] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [currentFrame, setCurrentFrame] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const liveSession = useLive().sessionId;
  const recordingBrowser = useRecordingBrowser();
  const live = Boolean(liveSession || recordingBrowser);
  /** Nothing to play yet (a first run): the controls and timeline step aside. */
  const hasVideo =
    Boolean(useBackgroundStore((s) => s.generatedVideoUrl)) && !live;
  /**
   * The controls and timeline belong to the video: with the agent's thread on
   * stage they step aside, so the thread has the whole height to read in.
   */
  const agentOnStage = useStageView((s) => s.view === "agent");
  const showEditor = hasVideo && !agentOnStage;
  const loadAgentLog = useAgentLog((s) => s.load);
  useEffect(() => {
    loadAgentLog(project?.sessionId ?? null);
  }, [loadAgentLog, project?.sessionId]);

  const playerRef = useRef<PlayerRef>(null);
  /** Last frame skipped to, so a bad landing cannot become a seek loop. */
  const lastJumpRef = useRef<number | null>(null);
  /** Project whose opening position has been set, so it happens once. */
  const positionedFor = useRef<string | null>(null);

  const skipForward = useCallback(() => {
    const current = playerRef.current;
    if (!current) {
      return;
    }
    const target = current.getCurrentFrame() + SKIP_SECONDS * FPS;
    current.seekTo(Math.min(target, durationInFrames - 1));
  }, [durationInFrames]);

  const skipBackward = useCallback(() => {
    const current = playerRef.current;
    if (!current) {
      return;
    }
    current.seekTo(Math.max(0, current.getCurrentFrame() - SKIP_SECONDS * FPS));
  }, []);

  const handleTogglePlay = () => {
    playerRef.current?.toggle();
  };

  const handleToggleMute = () => {
    const player = playerRef.current;
    if (!player) {
      return;
    }

    if (player.isMuted()) {
      player.unmute();
    } else {
      player.mute();
    }
  };
  const handleVolumeChange = (newVolume: number) => {
    playerRef.current?.setVolume(newVolume);
    setVolume(newVolume);
  };

  const handleDurationInFrames = useCallback((frames: number) => {
    setDurationInFrames(frames);
    setDuration(frames / FPS);
  }, []);

  const seekToFrame = useCallback(
    (frame: number) => {
      const current = playerRef.current;
      if (!current) {
        return;
      }
      const clamped = Math.min(
        Math.max(0, frame),
        Math.max(0, durationInFrames - 1)
      );
      current.seekTo(clamped);
    },
    [durationInFrames]
  );

  /**
   * Open on content, not on the blank frame a recording starts with.
   *
   * Raw footage almost always begins on an unloaded page — which is exactly why
   * the engine's first cut usually covers it. Landing there makes the editor
   * look broken, so the playhead starts at the first kept moment instead.
   */
  useEffect(() => {
    if (!slug || durationInFrames <= 1) return;
    if (positionedFor.current === slug) return;
    positionedFor.current = slug;

    if (!previewCuts || cutsApi.cuts.length === 0) return;
    const firstKept = nextPlayablePosition(0, cutsApi.cuts);
    if (firstKept === null) return;

    const frame = Math.min(
      Math.ceil((firstKept / 1000) * FPS),
      durationInFrames - 1
    );
    playerRef.current?.seekTo(frame);
  }, [slug, durationInFrames, previewCuts, cutsApi.cuts, mode]);

  /**
   * Steps the playhead over cut ranges as it reaches them, so the edit can be
   * judged immediately. Nothing is rendered until it is applied — this is the
   * clean cut as it *would* be, played out of the raw footage.
   */
  const handleFrameChange = useCallback(
    (frame: number) => {
      /**
       * Reflect the player's position first, always.
       *
       * Skipping used to return before this, so the playhead froze at the last
       * kept frame — and with cuts removing most of a recording, that is nearly
       * all the time. The position is true whether or not a skip follows.
       */
      setCurrentFrame(frame);
      setCurrentTime(frame / FPS);

      // durationInFrames is 1 until the player resolves the video's metadata.
      // Skipping before then clamped every jump to frame 0 — which sits inside
      // the first cut, so it seeked to 0 over and over.
      const ready = durationInFrames > 1;
      if (!(previewCuts && isPlaying && ready && cutsApi.cuts.length > 0)) {
        lastJumpRef.current = null;
        return;
      }

      const ms = (frame / FPS) * 1000;
      const jumpTo = nextPlayablePosition(ms, cutsApi.cuts);
      if (jumpTo === null) {
        lastJumpRef.current = null;
        return;
      }

      /**
       * ceil, not round: a cut ending at 10,378ms rounds to frame 311, which
       * sits at 10,366ms — still inside the cut. It then skips again, lands on
       * the same frame, and playback never advances.
       */
      const target = Math.ceil((jumpTo / 1000) * FPS);
      const lastFrame = durationInFrames - 1;

      if (target > lastFrame) {
        // Everything from here to the end is cut. Stop, rather than seek
        // backwards into footage that was just skipped.
        playerRef.current?.pause();
        return;
      }

      // Never seek to where we already are, whatever the arithmetic says.
      if (target !== frame && target !== lastJumpRef.current) {
        lastJumpRef.current = target;
        playerRef.current?.seekTo(target);
      }
    },
    [previewCuts, isPlaying, cutsApi.cuts, durationInFrames]
  );

  return (
    <>
      <div className="flex h-full min-h-0 flex-col gap-4 px-2.5 py-4">
        <LiveStage
          agent={<AgentPanel />}
          browser={
            <div className="flex h-full w-full flex-1 flex-col items-center justify-center">
              <div
                className="relative flex items-center justify-center overflow-hidden rounded-lg"
                style={{
                  aspectRatio: `${ratioValue}`,
                  height: "100%",
                  maxHeight: "70vh",
                }}
              >
                <RemotionPlayer
                  onDurationInFrames={handleDurationInFrames}
                  onFrameChange={handleFrameChange}
                  onMuteChange={setIsMuted}
                  onPlaybackChange={setIsPlaying}
                  onVolumeChange={setVolume}
                  ref={playerRef}
                  showBlurs={mode === "result"}
                />
                <BlurLayer />
              </div>
            </div>
          }
          live={live}
          status={
            <StageStatus duration={hasVideo ? duration : 0} live={live} />
          }
        />
        {showEditor ? (
          <EditorFooter
            currentTime={currentTime}
            duration={duration}
            isMuted={isMuted}
            isPlaying={isPlaying}
            onPlayPause={handleTogglePlay}
            onSkipBack={skipBackward}
            onSkipForward={skipForward}
            onToggleMute={handleToggleMute}
            onVolumeChange={handleVolumeChange}
            volume={volume}
          />
        ) : null}
      </div>
      {showEditor ? (
        <footer className="mt-auto flex flex-col gap-2 border-t p-2.5">
          <CutBar
            canEdit={canEditCuts}
            cutsApi={cutsApi}
            hasResult={Boolean(
              project?.session?.videos.audioClean ??
                project?.session?.videos.audio
            )}
            mode={mode}
            onModeChange={setMode}
            visible={Boolean(timeline)}
          />
          <StudioTimelines
            currentFrame={currentFrame}
            cutsApi={mode === "edit" ? cutsApi : undefined}
            durationInFrames={durationInFrames}
            onSeek={seekToFrame}
            sessionId={project?.sessionId ?? null}
            /**
             * Tracks only over the video they are measured on: they are
             * positioned in raw-footage time, and a clean variant is a different
             * length — drawing them over it would put every cut and step in the
             * wrong place.
             */
            timeline={tracksFit ? timeline : undefined}
          />
        </footer>
      ) : null}
    </>
  );
}

/** The agent's thread, with the agent panel under it as the prompt box. */
function AgentPanel() {
  const events = useAgentLog((s) => s.events);
  const live = useAgentLog((s) => s.live);
  const highlightId = useAgentLog((s) => s.highlightId);
  const sessionId = useAgentLog((s) => s.sessionId);
  return (
    <AgentThread
      composer={
        <div>
          <AgentTab compact />
        </div>
      }
      emptyText={
        sessionId
          ? "This demo was recorded before Castfy kept the agent's thread. Record it again to see it here."
          : "Paste a URL and say what to show. The agent's messages and tool calls show here as it works."
      }
      events={events}
      highlightId={highlightId}
      live={live}
      result={sessionId ? <ResultCard /> : null}
    />
  );
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Beside the toggle: what the agent is doing, or how long the demo is. */
function StageStatus({ live, duration }: { live: boolean; duration: number }) {
  const { step } = useLive();
  if (live) {
    return (
      <>
        <span className="size-1.5 flex-none rounded-full bg-red-500" />
        <span className="truncate">Recording{step ? ` · ${step}` : ""}</span>
      </>
    );
  }
  return duration > 0 ? <span>Recorded · {clock(duration)}</span> : null;
}
