import fs from 'node:fs/promises';
import path from 'node:path';
import { systemCursors } from './system-cursors.js';

/** The zooms the user removed on the timeline, kept with the recording. */
const ZOOM_EDITS_FILE = 'zoom-edits.json';

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Where auto-zoom should move to, from the segment recorder's clicks and
 * hovers (segments.json). Null for recordings that have none.
 *
 * Each event is tagged for remotion/zoom.ts with:
 * - its step's action (steps.json): typing into a field is recorded as a click
 *   on it, and zooms closer than a click;
 * - the clip it is in, which a zoom does not cross: the next clip can be
 *   another page or tab;
 * - `off` when the user removed its zoom (zoom-edits.json), so the preview and
 *   the export both leave it out.
 */
export async function readZoomTrack(dir) {
  const manifest = await readJson(path.join(dir, 'segments.json'));
  if (!manifest?.viewport) return null;
  const rawSteps = await readJson(path.join(dir, 'steps.json'));
  const actions = new Map(
    (Array.isArray(rawSteps) ? rawSteps : (rawSteps?.steps ?? [])).map((s) => [s.id, s.action])
  );
  const edits = await readJson(path.join(dir, ZOOM_EDITS_FILE));
  const off = new Set(edits?.off ?? []);
  const segments = manifest.segments ?? [];
  const recorded = segments.flatMap((segment) => {
    const action = (segment.stepIds ?? []).map((id) => actions.get(id)).find(Boolean);
    return (segment.events ?? []).map((event) => ({
      ...event,
      ...(action ? { action } : {}),
      clipStartMs: segment.startMs,
      clipEndMs: segment.endMs,
      ...(off.has(event.ms) ? { off: true } : {}),
    }));
  });
  // Zooms the user added on the timeline, in the clip they fall in.
  const added = (edits?.added ?? []).flatMap((zoom) => {
    const segment = segments.find((s) => zoom.ms >= s.startMs && zoom.ms < s.endMs);
    if (!segment) return [];
    return [
      {
        ...zoom,
        type: 'click',
        action: 'fill',
        added: true,
        clipStartMs: segment.startMs,
        clipEndMs: segment.endMs,
        ...(off.has(zoom.ms) ? { off: true } : {}),
      },
    ];
  });
  const events = [...recorded, ...added].sort((a, b) => a.ms - b.ms);
  // A screen recording keeps its zoom track with no clicks, so zooms can be added.
  if (events.length === 0 && !manifest.manual) return null;
  // The system's own cursor shapes, for the editor to draw (system-cursors.js).
  const cursors = await systemCursors();
  return { viewport: manifest.viewport, events, ...(Object.keys(cursors).length ? { cursors } : {}) };
}

/**
 * Saves which zooms the user removed, by the video time of the events they
 * zoom on, and returns the track as it now is.
 */
export async function saveZoomOff(dir, offMs) {
  const off = [...new Set((Array.isArray(offMs) ? offMs : []).filter(Number.isFinite))];
  // Added zooms stay saved: removing one hides it like any other, and
  // Restore brings it back.
  const edits = (await readJson(path.join(dir, ZOOM_EDITS_FILE))) ?? {};
  await fs.writeFile(
    path.join(dir, ZOOM_EDITS_FILE),
    JSON.stringify({ off, added: edits.added ?? [] }, null, 2)
  );
  return readZoomTrack(dir);
}

/**
 * Adds a zoom at a video time, aimed at where the pointer last was (the last
 * click or move before it), else the middle of the screen.
 */
export async function addZoom(dir, atMs) {
  const ms = Math.round(Number(atMs));
  const manifest = await readJson(path.join(dir, 'segments.json'));
  if (!(manifest?.viewport && Number.isFinite(ms))) return null;
  const events = (manifest.segments ?? []).flatMap((s) => s.events ?? []);
  const before = events.filter((e) => e.ms <= ms && Number.isFinite(e.x)).at(-1);
  const after = events.find((e) => e.ms > ms && Number.isFinite(e.x));
  const at = before ?? after;
  const zoom = {
    ms,
    x: at ? at.x : manifest.viewport.width / 2,
    y: at ? at.y : manifest.viewport.height / 2,
  };
  const edits = (await readJson(path.join(dir, ZOOM_EDITS_FILE))) ?? {};
  const added = [...(edits.added ?? []).filter((z) => z.ms !== ms), zoom];
  await fs.writeFile(
    path.join(dir, ZOOM_EDITS_FILE),
    JSON.stringify({ off: edits.off ?? [], added }, null, 2)
  );
  return readZoomTrack(dir);
}
