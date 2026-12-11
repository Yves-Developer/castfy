/** biome-ignore-all lint/correctness/noChildrenProp: for now */
"use client";

import { Button } from "@castfy/ui/components/button";
import { cn } from "@castfy/ui/lib/utils";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@castfy/ui/components/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupTextarea,
} from "@castfy/ui/components/input-group";
import { useForm, useStore } from "@tanstack/react-form";
import {
  AlertTriangle,
  ArrowUpIcon,
  LinkIcon,
  Loader2,
  MonitorIcon,
  SquareIcon,
  TerminalIcon,
  Volume1Icon,
  VolumeXIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { DotField, TOOL, ToolTile } from "@/components/brand";
import { bridge, type RunUsage } from "@/lib/bridge";
import { finishedRecording } from "@/lib/local-query";
import { useBackgroundStore } from "@/lib/store";
import type {
  AgentStep,
  AIProvider,
  InputRequest,
  PackagingStage,
  SseHandlers,
} from "@/types";
import { AnswerCard } from "./answer";
import { type ChangeMode, ChangeTake, lastRunFor } from "./change";
import {
  followJob,
  forgetActiveJob,
  generateDemo,
  inspectActiveJob,
  pickInitialVideo,
  readActiveJobId,
} from "./generate";
import { callForStep, useAgentLog } from "../../agent-thread/agent-log";
import { useStageView } from "../../agent-thread/stage-view";
import { useAgentModel } from "../../agent-thread/agent-models";
import { SelectModel } from "./models";
import { describeAction, PackagingProgress, StepsTimeline } from "./step";
import { RunUsageLine } from "./usage";
import { SelectVoice, useVoiceChoice } from "./voice";

const formSchema = z.object({
  webUrl: z.url("Please enter a valid URL."),
  aiPrompt: z.string().min(5, "AI prompt must be at least 5 characters."),
});

/**
 * The agent panel: the URL and prompt, the run's progress, and what to change
 * in a new take. `compact` is the same panel under the Agent view's thread,
 * where the thread itself shows the steps.
 */
export function AgentTab({ compact = false }: { compact?: boolean }) {
  const [selectedModel, setSelectedModel] = useState<AIProvider>("anthropic");
  const [voice, setVoice] = useVoiceChoice();
  const [agentModel, setAgentModel] = useAgentModel(selectedModel);

  const [status, setStatus] = useState<
    "idle" | "generating" | "completed" | "error"
  >("idle");
  const [steps, setSteps] = useState<AgentStep[]>([]);
  const [stages, setStages] = useState<PackagingStage[]>([]);
  const [currentStatusMessage, setCurrentStatusMessage] = useState("");
  const [videoUrl, setVideoUrl] = useState("");
  const [videos, setVideos] = useState<Record<string, string>>({});
  const [activeVideoTab, setActiveVideoTab] = useState<string>("");
  const { slug } = useParams();
  const [errorMessage, setErrorMessage] = useState("");
  const [usage, setUsage] = useState<RunUsage | null>(null);
  const [question, setQuestion] = useState<InputRequest | null>(null);
  /** What to change in a new take, typed after a recording finishes. */
  const [changeDraft, setChangeDraft] = useState("");
  /** Whether a change edits the finished video or records a new take. */
  const [changeMode, setChangeMode] = useState<ChangeMode>("edit");
  /** The run going on is the user recording their screen, not an agent. */
  const [manual, setManual] = useState(false);
  /** The recording on show is one you made of your own screen. */
  const [ownTake, setOwnTake] = useState(false);
  const changeInput = useRef<HTMLTextAreaElement>(null);

  // Shared by a fresh submit and by reattaching after a refresh, so both paths
  // render progress identically. Every setter is stable, hence no deps.
  const handlers = useMemo<SseHandlers>(
    () => ({
      onStatus: setCurrentStatusMessage,
      onStep: (step) => setSteps((prev) => [...prev, step]),
      onInput: setQuestion,
      onInputDone: (id) =>
        setQuestion((current) => (current?.id === id ? null : current)),
      onReset: () => {
        setQuestion(null);
        setSteps([]);
        setStages([]);
      },
      onStage: (stage) =>
        setStages((prev) =>
          prev.some((s) => s.key === stage.key) ? prev : [...prev, stage]
        ),
      onCompleted: (data) => {
        if (data.videos) {
          setVideos(data.videos);
          const initial = pickInitialVideo(data.videos, data.videoUrl);
          setActiveVideoTab(initial.tab);
          setVideoUrl(initial.url);
          // expose generated URL to global store so player can pick it up
          useBackgroundStore.getState().setGeneratedVideoUrl(initial.url);
        } else if (data.videoUrl) {
          setVideoUrl(data.videoUrl);
          useBackgroundStore.getState().setGeneratedVideoUrl(data.videoUrl);
        }
        // The live steps carry timing and cut markers that steps.json's
        // summary does not, so only fall back to it when nothing streamed.
        if (data.steps) {
          setSteps((prev) => (prev.length > 0 ? prev : (data.steps ?? [])));
        }
        setUsage(data.usage ?? null);
        setQuestion(null);
        setStatus("completed");
      },
      onError: (message) => {
        setQuestion(null);
        setErrorMessage(message);
        setStatus("error");
      },
    }),
    []
  );

  /**
   * Reattach to a run that outlived the page. The job kept going in the worker;
   * replaying its event log from seq 0 rebuilds the timeline, including the
   * steps that happened while this tab was closed.
   */
  useEffect(() => {
    const jobId = readActiveJobId();
    let abandoned = false;
    if (!jobId) {
      // No run going: show the project's last recording, steps included, so
      // coming back to a demo does not look like it was never recorded.
      if (slug) {
        bridge
          .project(slug)
          .then((project) => {
            setOwnTake(Boolean(project?.session?.manual));
            return finishedRecording(project?.sessionId);
          })
          .then((recording) => {
            if (!abandoned && recording?.status === "completed") {
              handlers.onCompleted({
                steps: recording.steps as AgentStep[],
                videoUrl: recording.videoUrl,
                videos: recording.videos,
                usage: recording.usage,
              });
            }
          })
          .catch(() => {
            // Nothing to show; the form stays.
          });
      }
      return () => {
        abandoned = true;
      };
    }

    inspectActiveJob(jobId)
      .then((job) => {
        if (abandoned) {
          return;
        }
        if (!job) {
          // Stale id — a different deployment, or the row is gone.
          forgetActiveJob();
          return;
        }
        setStatus("generating");
        setCurrentStatusMessage("Reattaching to a recording in progress…");
        return followJob(jobId, handlers);
      })
      .catch((err: unknown) => {
        if (!abandoned) {
          console.error("Failed to reattach to job:", err);
          forgetActiveJob();
        }
      });

    return () => {
      abandoned = true;
    };
  }, [handlers, slug]);

  // A screen recording of this project: its progress, then its result.
  useEffect(
    () =>
      bridge.onManualState?.((state) => {
        if ((state.projectId ?? "") !== (slug ?? "")) {
          return;
        }
        if (state.status === "countdown" || state.status === "recording") {
          setManual(true);
          setStatus("generating");
          setSteps([]);
          setStages([]);
          setErrorMessage("");
          setCurrentStatusMessage(
            state.status === "countdown" ? "Get ready: recording in 3 seconds…" : "Recording your screen…"
          );
        } else if (state.status === "processing") {
          setCurrentStatusMessage("Cutting the waiting and finding your clicks…");
        } else if (state.status === "done") {
          setManual(false);
          setOwnTake(true);
          finishedRecording(state.sessionId)
            .then((recording) => {
              if (!recording) {
                throw new Error("missing");
              }
              handlers.onCompleted({
                steps: recording.steps as AgentStep[],
                videoUrl: recording.videoUrl,
                videos: recording.videos,
              });
            })
            .catch(() => handlers.onError("The recording finished but could not be opened."));
        } else if (state.status === "cancelled") {
          setManual(false);
          setStatus("idle");
          // Discarded: back to the recording this project already had, if any.
          if (slug) {
            bridge
              .project(slug)
              .then((project) => {
                setOwnTake(Boolean(project?.session?.manual));
                return finishedRecording(project?.sessionId);
              })
              .then((recording) => {
                if (recording?.status === "completed") {
                  handlers.onCompleted({
                    steps: recording.steps as AgentStep[],
                    videoUrl: recording.videoUrl,
                    videos: recording.videos,
                    usage: recording.usage,
                  });
                }
              })
              .catch(() => {
                // Nothing to go back to; the form stays.
              });
          }
        } else if (state.status === "error") {
          setManual(false);
          handlers.onError(state.error ?? "The screen recording failed.");
        }
      }),
    [handlers, slug]
  );

  /** Castfy steps aside and you choose the screen to record. */
  const pickScreen = () => {
    setErrorMessage("");
    bridge
      .manualPick?.({ projectId: slug ?? null })
      .then((result) => {
        if (!result.ok) {
          handlers.onError(result.error ?? "Castfy could not start a screen recording.");
        }
      })
      .catch(() => handlers.onError("Castfy could not start a screen recording."));
  };

  /** Back to the form, for another take. The recording itself is kept. */
  const startOver = () => {
    if (ownTake) {
      // You recorded it yourself: another take is yours to record too.
      pickScreen();
      return;
    }
    setStatus("idle");
    setErrorMessage("");
    setCurrentStatusMessage("");
    setSteps([]);
    setStages([]);
  };

  const form = useForm({
    defaultValues: {
      webUrl: "",
      aiPrompt: "",
    },
    validators: {
      onSubmit: formSchema,
    },
    onSubmit: ({ value }) => startRun(value),
  });

  /**
   * Starts a recording into this project. With `retake`, a new take of the
   * last one: the agent gets that take's steps and what to change.
   */
  function startRun(
    value: { webUrl: string; aiPrompt: string },
    retake?: { change: string; previousSteps: string[] }
  ) {
    setStatus("generating");
    setSteps([]);
    setStages([]);
    setVideoUrl("");
    setVideos({});
    setActiveVideoTab("");
    setErrorMessage("");
    setCurrentStatusMessage("Initializing session...");
    // clear any previously generated video
    useBackgroundStore.getState().setGeneratedVideoUrl(null);

    const params = new URLSearchParams({
      url: value.webUrl,
      promptGoal: value.aiPrompt,
      provider: selectedModel,
      voice: voice ?? "",
      // Links the recording this produces back to the open project, so the
      // library card stops being a draft and starts playing.
      projectId: slug ?? "",
    });
    if (retake) {
      params.set("change", retake.change);
      for (const step of retake.previousSteps) {
        params.append("previousStep", step);
      }
    }

    generateDemo(params, handlers).catch((err) => {
      console.error(err);
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to start generation."
      );
      setStatus("error");
    });
  }

  /**
   * "Edit this video": the agent changes the finished video (blur boxes),
   * nothing is recorded. The steps and the video stay on screen meanwhile;
   * the thread follows the edit on the Agent view.
   */
  const editVideo = (change: string) => {
    setStatus("generating");
    setErrorMessage("");
    setQuestion(null);
    setCurrentStatusMessage("Editing the video...");
    setChangeDraft("");
    useStageView.getState().set("agent");
    const params = new URLSearchParams({
      url: "",
      promptGoal: "",
      provider: selectedModel,
      projectId: slug ?? "",
      change,
      mode: "edit",
    });
    generateDemo(params, handlers).catch((err) => {
      setErrorMessage(err instanceof Error ? err.message : "Failed to start the edit.");
      setStatus("error");
    });
  };

  /**
   * "Change something": records a new take with the same URL and goal. They
   * come from the form when it still has them, else from the run log, which
   * survives a restart.
   */
  const changeTake = async (change: string, mode: ChangeMode = "retake") => {
    if (mode === "edit") {
      editVideo(change);
      return;
    }
    // You recorded it yourself: a new take is yours to record too.
    const project = slug ? await bridge.project(slug).catch(() => null) : null;
    if (project?.session?.manual) {
      pickScreen();
      return;
    }
    const values = form.state.values;
    const known =
      values.webUrl && values.aiPrompt
        ? { url: values.webUrl, goal: values.aiPrompt }
        : await lastRunFor(slug);
    if (!known) {
      setErrorMessage(
        "Could not find how this demo was recorded. Use Record again instead."
      );
      setStatus("error");
      return;
    }
    const previousSteps = steps.map(
      (step) => `${describeAction(step.action).label}: ${step.description}`
    );
    setChangeDraft("");
    startRun(
      { webUrl: known.url, aiPrompt: known.goal },
      { change, previousSteps }
    );
  };

  /** "Change" on a step: starts the request with that step, as "@3". */
  const changeStep = (index: number, _step: AgentStep) => {
    const prefix = `@${index + 1} `;
    setChangeDraft((draft) =>
      draft.trim() ? `${draft.trim()}\n${prefix}` : prefix
    );
    requestAnimationFrame(() => {
      const input = changeInput.current;
      input?.focus();
      input?.setSelectionRange(input.value.length, input.value.length);
    });
  };

  const webUrlValue = useStore(
    form.store,
    (state) => state.values.webUrl ?? ""
  );
  const aiPromptValue = useStore(
    form.store,
    (state) => state.values.aiPrompt ?? ""
  );

  const isSubmitDisabled = !(webUrlValue.trim() || aiPromptValue.trim());

  return (
    <div
      className={cn(
        "flex flex-col",
        !compact && "h-full",
        // Under the thread, the run's status sits in a card like the prompt box.
        compact &&
          (status === "generating" || status === "error") &&
          "rounded-xl border bg-background px-3 pb-2"
      )}
    >
      {status === "idle" && (
        <form
          className={cn(!compact && "h-full flex-1")}
          id="agent-demo-form"
          onSubmit={(e) => {
            e.preventDefault();
            form.handleSubmit();
          }}
        >
          <FieldGroup className={cn(compact ? "gap-2" : "h-full")}>
            <form.Field
              children={(field) => {
                const isInvalid =
                  field.state.meta.isTouched && !field.state.meta.isValid;
                return (
                  <Field data-invalid={isInvalid}>
                    <FieldLabel className="sr-only" htmlFor={field.name}>
                      Web URL
                    </FieldLabel>
                    <InputGroup className="h-7.5">
                      <InputGroupInput
                        aria-invalid={isInvalid}
                        autoComplete="off"
                        className="font-medium text-xs placeholder:text-xs"
                        id={field.name}
                        name={field.name}
                        onBlur={field.handleBlur}
                        onChange={(e) => field.handleChange(e.target.value)}
                        placeholder="Product Url"
                        value={field.state.value}
                      />
                      <InputGroupAddon>
                        <LinkIcon className="size-3" strokeWidth={2.7} />
                      </InputGroupAddon>
                    </InputGroup>

                    {isInvalid && (
                      <FieldError
                        className="text-xs"
                        errors={field.state.meta.errors}
                      />
                    )}
                  </Field>
                );
              }}
              name="webUrl"
            />
            <div
              className={cn(
                "relative flex h-full flex-1 flex-col items-center justify-center gap-3 overflow-hidden text-center text-muted-foreground",
                compact && "hidden"
              )}
            >
              <DotField />
              <ToolTile
                className="relative size-9 rounded-xl [&_svg]:size-4.5"
                color={TOOL.agent}
              >
                <TerminalIcon />
              </ToolTile>
              <p className="relative font-medium text-foreground text-sm">
                Your agent records it
              </p>
              <p className="relative max-w-52 text-balance text-[13px] leading-5">
                Paste the URL above, then say below what to show.
              </p>
              <div className="relative mt-3 flex flex-col items-center gap-2">
                <span className="text-[11px] uppercase tracking-wide">or</span>
                <Button
                  onClick={() => pickScreen()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <MonitorIcon />
                  Record your screen
                </Button>
                <span className="max-w-52 text-balance text-[11px] leading-4">
                  Any app. Castfy cuts the waiting and zooms on your clicks.
                </span>
              </div>
            </div>
            <div className="mt-auto block">
              <InputGroup>
                <form.Field
                  children={(field) => {
                    const isInvalid =
                      field.state.meta.isTouched && !field.state.meta.isValid;
                    return (
                      <Field data-invalid={isInvalid}>
                        <FieldLabel className="sr-only" htmlFor={field.name}>
                          AI Prompt
                        </FieldLabel>
                        <InputGroupTextarea
                          aria-invalid={isInvalid}
                          className="resize-none text-xs"
                          id={field.name}
                          name={field.name}
                          onBlur={field.handleBlur}
                          onChange={(e) => field.handleChange(e.target.value)}
                          placeholder="Generate demo..."
                          rows={compact ? 3 : 6}
                          value={field.state.value}
                        />

                        {isInvalid && (
                          <FieldError
                            className="px-1 text-xs"
                            errors={field.state.meta.errors}
                          />
                        )}
                      </Field>
                    );
                  }}
                  name="aiPrompt"
                />
                <InputGroupAddon
                  align="block-end"
                  className="flex justify-between border-foreground/10 border-t"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <SelectModel
                      model={agentModel}
                      onModelChange={setAgentModel}
                      selectedModel={selectedModel}
                      setSelectedModelAction={(id) => {
                        setSelectedModel(id as AIProvider);
                      }}
                    />
                    <SelectVoice onChange={setVoice} voice={voice} />
                  </div>
                  <div className="flex flex-none items-center gap-2">
                    {compact ? (
                      <Button
                        aria-label="Record your screen yourself"
                        className="rounded-full"
                        onClick={() => pickScreen()}
                        size="icon-xs"
                        title="Record your screen yourself"
                        type="button"
                        variant="ghost"
                      >
                        <MonitorIcon />
                      </Button>
                    ) : null}
                    <Button
                      aria-disabled={isSubmitDisabled}
                      className="rounded-full"
                      disabled={isSubmitDisabled}
                      size="icon-xs"
                      type="submit"
                      variant="brand"
                    >
                      <ArrowUpIcon strokeWidth={2.7} />
                    </Button>
                  </div>
                </InputGroupAddon>
              </InputGroup>
            </div>
          </FieldGroup>
        </form>
      )}

      {status !== "idle" && (
        // min-h-0 is load-bearing: a flex child refuses to shrink below its
        // content without it, so overflow-y-auto alone never scrolls and a long
        // step timeline just runs off the bottom of the panel.
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            // Under the thread it is short, and must not clip the @ list.
            !compact && "overflow-y-auto"
          )}
        >
          <div
            className={cn(
              "py-2",
              !compact && "border-b",
              // Under the thread a finished run needs only "Change something".
              compact && status === "completed" && "hidden"
            )}
          >
            <div className="flex items-center justify-between">
              <div>
                <p className="font-medium text-xs">
                  {status === "generating" &&
                    (manual ? "Recording your screen" : "Recording Demo Video...")}
                  {status === "completed" &&
                    (ownTake ? "Screen recording ready" : "Demo Recording Completed!")}
                  {status === "error" &&
                    (errorMessage === STOPPED
                      ? "Recording stopped"
                      : "Generation Failed")}
                </p>
                <p className="mt-1.5 flex items-center gap-2 text-muted-foreground text-xs">
                  {status === "generating" && (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin text-primary" />
                      <span className="font-medium text-muted-foreground">
                        {currentStatusMessage}
                      </span>
                    </>
                  )}
                  {status === "completed" &&
                    !compact &&
                    (ownTake
                      ? "Castfy cut the waiting and zoomed in on your clicks. Ask your agent below to edit it."
                      : "Deliverables have been successfully saved.")}
                  {status === "error" &&
                    (errorMessage === STOPPED
                      ? "The steps it took are below."
                      : "An error occurred during execution.")}
                </p>
                {status === "completed" && usage && !compact ? (
                  <RunUsageLine usage={usage} />
                ) : null}
              </div>
              {status === "generating" && (
                <Button
                  onClick={() => {
                    setCurrentStatusMessage("Stopping…");
                    const stop = manual ? bridge.manualStop?.() : bridge.cancel();
                    stop?.catch(() => {
                      // Already over; its own result arrives anyway.
                    });
                  }}
                  size="sm"
                  type="button"
                  variant="secondary"
                >
                  <SquareIcon className="size-3" />
                  Stop
                </Button>
              )}
              {status === "completed" && (
                <Button
                  onClick={startOver}
                  size="sm"
                  type="button"
                  variant="secondary"
                >
                  Record again
                </Button>
              )}
            </div>
          </div>

          <div
            className={cn(
              compact ? "space-y-3" : "space-y-6 pt-6",
              compact && status !== "completed" && "pt-3"
            )}
          >
            {/* Real-time steps, then packaging once castfy0_end starts */}
            {question && status === "generating" ? (
              <AnswerCard
                key={question.id}
                onAnswered={() => setQuestion(null)}
                request={question}
              />
            ) : null}
            {compact ? null : (
              <StepsTimeline
                live={status === "generating"}
                title={ownTake || manual ? "Your actions" : "Agent actions"}
                onChangeStep={status === "completed" && !ownTake ? changeStep : undefined}
                onShowStep={(step) => {
                  const log = useAgentLog.getState();
                  log.highlight(callForStep(log.events, step));
                }}
                steps={steps}
              />
            )}
            {compact && status === "completed" ? null : (
              <PackagingProgress
                finished={status === "completed"}
                stages={stages}
              />
            )}
            {status === "completed" && steps.length > 0 ? (
              // Kept in reach at the bottom, like the first prompt box.
              <div
                className={cn(
                  !compact && "sticky bottom-0 z-20 bg-background pt-2 pb-1"
                )}
              >
                <ChangeTake
                  draft={changeDraft}
                  editUnavailable={
                    ["claude-code", "opencode", "anthropic"].includes(selectedModel)
                      ? null
                      : "Editing the video works with Claude Code and OpenCode for now."
                  }
                  mode={changeMode}
                  onDraftChange={setChangeDraft}
                  onModeChange={setChangeMode}
                  onSubmit={changeTake}
                  ref={changeInput}
                  steps={steps.map((step) => ({
                    label: describeAction(step.action).label,
                    description: step.description,
                  }))}
                  tools={
                    <>
                      <SelectModel
                        model={agentModel}
                        onModelChange={setAgentModel}
                        selectedModel={selectedModel}
                        setSelectedModelAction={(id) => {
                          setSelectedModel(id as AIProvider);
                        }}
                      />
                      <SelectVoice onChange={setVoice} voice={voice} />
                    </>
                  }
                />
              </div>
            ) : null}

            {/* Error Message display */}
            {status === "error" && errorMessage === STOPPED && (
              <Button
                className="w-full"
                onClick={startOver}
                size="sm"
                type="button"
                variant="secondary"
              >
                Record again
              </Button>
            )}
            {status === "error" && errorMessage !== STOPPED && (
              <div className="flex flex-col gap-3 rounded-lg border p-4 text-destructive text-xs">
                <div className="flex gap-3">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  <div>
                    <h4 className="font-medium">Execution Error</h4>
                    <p className="mt-1">{errorMessage}</p>
                  </div>
                </div>
                {NOT_SIGNED_IN.test(errorMessage) && <SignInButton />}
                <Button
                  className="w-full"
                  onClick={startOver}
                  size="sm"
                  type="button"
                  variant={"secondary"}
                >
                  Restart
                </Button>
              </div>
            )}

            {/* Video Player Display */}
            {!compact && status === "completed" && videoUrl && (
              <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
                <h3 className="font-medium text-xs">Recorded Video</h3>
                {Object.keys(videos).length > 1 && (
                  <div className="inline-flex rounded-xl border bg-muted/40 p-1">
                    {videos.audioClean && (
                      <Button
                        onClick={() => {
                          setActiveVideoTab("audioClean");
                          setVideoUrl(videos.audioClean);
                        }}
                        size="sm"
                        type="button"
                        variant={
                          activeVideoTab === "audioClean"
                            ? "secondary"
                            : "outline"
                        }
                      >
                        🔊 Clean
                      </Button>
                    )}
                    {videos.audio && (
                      <Button
                        onClick={() => {
                          setActiveVideoTab("audio");
                          setVideoUrl(videos.audio);
                        }}
                        size="sm"
                        type="button"
                        variant={
                          activeVideoTab === "audio" ? "secondary" : "outline"
                        }
                      >
                        <Volume1Icon className="size-3.5" /> Raw
                      </Button>
                    )}
                    {videos.clean && (
                      <Button
                        onClick={() => {
                          setActiveVideoTab("clean");
                          setVideoUrl(videos.clean);
                        }}
                        size="sm"
                        type="button"
                        variant={
                          activeVideoTab === "clean" ? "secondary" : "outline"
                        }
                      >
                        <VolumeXIcon className="size-3.5" /> Clean
                      </Button>
                    )}
                    {videos.raw && (
                      <Button
                        onClick={() => {
                          setActiveVideoTab("raw");
                          setVideoUrl(videos.raw);
                        }}
                        size="sm"
                        type="button"
                        variant={
                          activeVideoTab === "raw" ? "secondary" : "outline"
                        }
                      >
                        <VolumeXIcon className="size-3.5" /> Raw
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** How the run log words a recording the user stopped (local-query.ts). */
const STOPPED = "You stopped the recording.";

/** How the app words a signed-out agent, before a run or after one. */
const NOT_SIGNED_IN = /not signed in/i;

/**
 * Opens the agent's own login in a terminal. The user signs in there, in
 * their browser; Castfy never handles the credentials.
 */
function SignInButton() {
  const [state, setState] = useState<"idle" | "opening" | "opened" | "failed">(
    "idle"
  );
  const [detail, setDetail] = useState("");

  return (
    <div className="flex flex-col gap-2">
      <Button
        className="w-full"
        disabled={state === "opening"}
        onClick={async () => {
          setState("opening");
          const result = await bridge.login(null).catch(() => null);
          if (result?.ok) {
            setState("opened");
          } else {
            setState("failed");
            setDetail(result?.error ?? "Could not open a terminal.");
          }
        }}
        size="sm"
        variant="brand"
      >
        {state === "opening" ? "Opening Terminal…" : "Sign in"}
      </Button>
      {state === "opened" && (
        <p className="text-muted-foreground">
          Finish signing in in the Terminal window that opened, then try again.
        </p>
      )}
      {state === "failed" && <p className="text-muted-foreground">{detail}</p>}
    </div>
  );
}
