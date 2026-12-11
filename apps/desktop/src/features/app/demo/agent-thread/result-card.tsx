import { Button } from "@castfy/ui/components/button";
import { EyeOffIcon, PlayIcon } from "lucide-react";
import { useState } from "react";
import { useBackgroundStore } from "@/lib/store";
import { useStageView } from "./stage-view";

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * The finished video at the end of the agent's thread, as a chat shows what
 * it made: a still to play, its length, the layers on it, and the way to the
 * Video tab where it plays and can be changed by hand.
 */
export function ResultCard() {
  const url = useBackgroundStore((s) => s.generatedVideoUrl);
  const blurs = useBackgroundStore((s) => s.blurs.length);
  const showVideo = () => useStageView.getState().set("browser");
  const [length, setLength] = useState<number | null>(null);
  if (!url) {
    return null;
  }
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <button
        aria-label="Watch it in the Video tab"
        className="group relative block aspect-video w-full bg-black"
        onClick={showVideo}
        type="button"
      >
        <video
          className="size-full object-contain"
          muted
          onLoadedMetadata={(e) => setLength(e.currentTarget.duration)}
          preload="metadata"
          // A frame past the blank start, as the still.
          src={`${url}#t=2`}
        />
        <span className="absolute inset-0 grid place-items-center bg-black/10 transition-colors group-hover:bg-black/25">
          <span className="grid size-10 place-items-center rounded-full bg-white/90 text-black shadow">
            <PlayIcon className="ml-0.5 size-4 fill-current" />
          </span>
        </span>
      </button>
      <div className="flex items-center gap-3 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <p className="font-medium text-[13px] text-foreground">Your demo</p>
          <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            {length && Number.isFinite(length) ? <span>{clock(length)}</span> : null}
            {blurs > 0 ? (
              <span className="inline-flex items-center gap-1 before:mr-0.5 before:content-['·']">
                <EyeOffIcon className="size-3" />
                {blurs} {blurs === 1 ? "blur" : "blurs"}
              </span>
            ) : null}
          </p>
        </div>
        <Button onClick={showVideo} size="xs" variant="outline">
          Open in Video tab
        </Button>
      </div>
    </div>
  );
}
