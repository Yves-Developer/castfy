#!/usr/bin/env node
/**
 * castfy_edit: the tools an agent edits a finished demo with.
 *
 * Castfy starts this as an MCP server (stdio) for an edit run, with
 * CASTFY_EDIT_FILE pointing at the run's edit file (main.js writes it): the
 * video to edit, its steps and voice lines, and the blur boxes already on it.
 * The agent looks at the video as contact sheets of frames with a grid,
 * places blur boxes, and checks them; every change is written back to the
 * same file, which Castfy turns into the project's blur layers when the run
 * ends. Nothing here re-encodes the video: the boxes are drawn at preview
 * and export, so every edit can be undone.
 *
 * Frames come from the ffmpeg Remotion ships with the app. That build has no
 * drawing filters, so the sheets (tiles, grid, boxes) are drawn here, on raw
 * RGB frames, and written as PNG with zlib.
 */
import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { deflateSync } from "node:zlib";

const FILE = process.env.CASTFY_EDIT_FILE;
/** Each tile in a sheet, in pixels. */
const TILE_W = 480;
const MAX_TILES = 12;
const COLS = 3;
const GAP = 6;

let renderInternals = null;
async function ffmpeg(args) {
  renderInternals ??= (await import("@remotion/renderer")).RenderInternals;
  const result = await renderInternals.callFf({
    bin: "ffmpeg",
    args,
    indent: false,
    logLevel: "error",
    binariesDirectory: null,
    cancelSignal: undefined,
    options: { encoding: null, maxBuffer: 256 * 1024 * 1024 },
  });
  return result.stdout;
}

async function readEdit() {
  return JSON.parse(await readFile(FILE, "utf8"));
}

async function writeEdit(edit) {
  await writeFile(FILE, `${JSON.stringify(edit, null, 2)}\n`);
}

const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

/** One frame at `t` seconds, cropped to `region` (fractions), scaled to the tile size. */
async function frameAt(edit, t, region, tileH) {
  const crop = region
    ? `crop=iw*${region.w}:ih*${region.h}:iw*${region.x}:ih*${region.y},`
    : "";
  const buf = await ffmpeg([
    "-v",
    "error",
    "-ss",
    String(Math.max(0, t)),
    "-i",
    edit.video,
    "-frames:v",
    "1",
    "-vf",
    `${crop}scale=${TILE_W}:${tileH}`,
    "-c:v",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-f",
    "image2pipe",
    "-",
  ]);
  return buf.length === TILE_W * tileH * 3 ? buf : null;
}

/** A PNG from RGB rows. */
function png(width, height, rgb) {
  const crcTable = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return c;
  });
  const crc = (bytes) => {
    let c = -1;
    for (const b of bytes) {
      c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    }
    return (c ^ -1) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function blend(sheet, sw, x, y, color, alpha) {
  const i = (y * sw + x) * 3;
  for (let c = 0; c < 3; c++) {
    sheet[i + c] = Math.round(sheet[i + c] * (1 - alpha) + color[c] * alpha);
  }
}

/**
 * A contact sheet of frames from `from` to `to`, every `every` seconds: a
 * grid line every `step` of the full frame (thicker every 0.5), and, when
 * checking, the blur boxes shown at each frame drawn as solid grey with a red
 * edge, so anything not covered is easy to see.
 */
async function sheet(edit, { from, to, every, region, boxes }) {
  const aspect = edit.height / edit.width;
  const view = region ?? { x: 0, y: 0, w: 1, h: 1 };
  const tileH = Math.max(2, Math.round((TILE_W * aspect * view.h) / view.w / 2) * 2);
  const times = [];
  for (let t = from; t <= to + 1e-6 && times.length < MAX_TILES; t += every) {
    times.push(round(Math.min(t, edit.durationMs / 1000 - 0.05), 2));
  }
  const rows = Math.ceil(times.length / COLS);
  const cols = Math.min(COLS, times.length);
  const sw = cols * TILE_W + (cols + 1) * GAP;
  const sh = rows * tileH + (rows + 1) * GAP;
  const out = Buffer.alloc(sw * sh * 3, 255);
  const step = view.w <= 0.3 ? 0.02 : view.w <= 0.6 ? 0.05 : 0.1;

  for (const [i, t] of times.entries()) {
    const frame = await frameAt(edit, t, region, tileH);
    const ox = GAP + (i % COLS) * (TILE_W + GAP);
    const oy = GAP + Math.floor(i / COLS) * (tileH + GAP);
    if (!frame) {
      continue;
    }
    for (let y = 0; y < tileH; y++) {
      frame.copy(out, ((oy + y) * sw + ox) * 3, y * TILE_W * 3, (y + 1) * TILE_W * 3);
    }
    // Frame fraction <-> tile pixel.
    const px = (fx) => Math.round(((fx - view.x) / view.w) * TILE_W);
    const py = (fy) => Math.round(((fy - view.y) / view.h) * tileH);
    for (const box of boxes ?? []) {
      if (t * 1000 < box.startMs || t * 1000 >= box.endMs) {
        continue;
      }
      const x0 = Math.max(0, px(box.x));
      const x1 = Math.min(TILE_W - 1, px(box.x + box.w));
      const y0 = Math.max(0, py(box.y));
      const y1 = Math.min(tileH - 1, py(box.y + box.h));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const edge = y - y0 < 2 || y1 - y < 2 || x - x0 < 2 || x1 - x < 2;
          blend(out, sw, ox + x, oy + y, edge ? [220, 30, 30] : [150, 150, 150], edge ? 1 : 0.92);
        }
      }
    }
    const firstX = Math.ceil(view.x / step - 1e-9) * step;
    for (let fx = firstX; fx < view.x + view.w; fx += step) {
      const x = px(fx);
      const strong = Math.abs((fx * 2) % 1) < 1e-6 || Math.abs((fx * 2) % 1) > 1 - 1e-6;
      for (let y = 0; y < tileH; y++) {
        if (x >= 0 && x < TILE_W) {
          blend(out, sw, ox + x, oy + y, [0, 120, 255], strong ? 0.75 : 0.4);
        }
      }
    }
    const firstY = Math.ceil(view.y / step - 1e-9) * step;
    for (let fy = firstY; fy < view.y + view.h; fy += step) {
      const y = py(fy);
      const strong = Math.abs((fy * 2) % 1) < 1e-6 || Math.abs((fy * 2) % 1) > 1 - 1e-6;
      for (let x = 0; x < TILE_W; x++) {
        if (y >= 0 && y < tileH) {
          blend(out, sw, ox + x, oy + y, [0, 120, 255], strong ? 0.75 : 0.4);
        }
      }
    }
  }

  const gridX = [];
  for (let fx = Math.ceil(view.x / step - 1e-9) * step; fx < view.x + view.w; fx += step) {
    gridX.push(round(fx, 2));
  }
  const gridY = [];
  for (let fy = Math.ceil(view.y / step - 1e-9) * step; fy < view.y + view.h; fy += step) {
    gridY.push(round(fy, 2));
  }
  const text = [
    `${times.length} frames, left to right then top to bottom, at: ${times.map((t) => `${t}s`).join(", ")}.`,
    region
      ? `Each tile shows only the region x ${view.x}–${round(view.x + view.w)}, y ${view.y}–${round(view.y + view.h)} of the frame.`
      : "Each tile is the whole frame.",
    `Blue lines mark positions as fractions of the whole frame: vertical lines at x = ${gridX.join(", ")}; horizontal lines at y = ${gridY.join(", ")} (lines at 0.5 are stronger).`,
    boxes
      ? "Blur boxes shown at each frame are solid grey with a red edge: anything readable outside them is not hidden."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { text, image: png(sw, sh, out) };
}

function readRange(args, edit) {
  const duration = edit.durationMs / 1000;
  const from = Math.max(0, Number(args.from_s ?? 0));
  const to = Math.min(duration, Number(args.to_s ?? duration));
  if (!(to >= from)) {
    throw new Error(`to_s must be after from_s, within 0–${round(duration, 2)}s.`);
  }
  const fitting = (to - from) / (MAX_TILES - 1) || 0.1;
  const every = Math.max(0.1, Number(args.every_s ?? Math.max(fitting, 0.5)));
  const r = args.region;
  const region =
    r && typeof r === "object"
      ? {
          x: clamp(r.x, 0, 0.95),
          y: clamp(r.y, 0, 0.95),
          w: clamp(r.w, 0.05, 1),
          h: clamp(r.h, 0.05, 1),
        }
      : null;
  if (region) {
    region.w = Math.min(region.w, 1 - region.x);
    region.h = Math.min(region.h, 1 - region.y);
  }
  return { from, to, every, region };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));

const REGION = {
  type: "object",
  description: "Optional: zoom into part of the frame (fractions 0–1 of the whole frame) to read small things.",
  properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } },
  required: ["x", "y", "w", "h"],
};
const RANGE = {
  from_s: { type: "number", description: "Start, seconds in the finished video." },
  to_s: { type: "number", description: "End, seconds in the finished video." },
  every_s: { type: "number", description: "Seconds between frames (at least 0.1). At most 12 frames per call." },
  region: REGION,
};

const TOOLS = [
  {
    name: "video_info",
    description:
      "The finished demo you are editing: its length and size, the agent's steps and the voice lines with their times, and the blur boxes already on it. Start here.",
    inputSchema: { type: "object", properties: {} },
    async run(_args, edit) {
      return {
        text: JSON.stringify(
          {
            duration_s: round(edit.durationMs / 1000, 2),
            width: edit.width,
            height: edit.height,
            steps: edit.steps ?? [],
            voice: edit.narration ?? [],
            blurs: (edit.blurs ?? []).map(asTool),
          },
          null,
          2
        ),
      };
    },
  },
  {
    name: "look",
    description:
      "Look at the finished video: a contact sheet of frames between two times, with a grid in fractions of the frame. Use it to find what to hide and where it is on each screen; zoom in with region to read small text.",
    inputSchema: { type: "object", properties: RANGE, required: ["from_s", "to_s"] },
    async run(args, edit) {
      return sheet(edit, readRange(args, edit));
    },
  },
  {
    name: "blur_add",
    description:
      "Hide a rectangle of the video from one time to another. Position and size are fractions (0–1) of the whole frame. When the page scrolls, zooms or changes layout, the thing moves: add one box per screen, overlapping a little at the change. Pad boxes a little beyond the text.",
    inputSchema: {
      type: "object",
      properties: {
        from_s: { type: "number" },
        to_s: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
        label: { type: "string", description: "What it hides, e.g. \"email on the sign-in form\"." },
      },
      required: ["from_s", "to_s", "x", "y", "w", "h"],
    },
    async run(args, edit) {
      const box = toBox(args, `agent-${Date.now().toString(36)}-${(edit.blurs ?? []).length}`);
      edit.blurs = [...(edit.blurs ?? []), box];
      await writeEdit(edit);
      return { text: `Added blur ${box.id}: ${JSON.stringify(asTool(box))}` };
    },
  },
  {
    name: "blur_update",
    description: "Move, resize or retime a blur box by its id (from video_info or blur_add). Give only what changes.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        from_s: { type: "number" },
        to_s: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
      },
      required: ["id"],
    },
    async run(args, edit) {
      const box = (edit.blurs ?? []).find((b) => b.id === args.id);
      if (!box) {
        throw new Error(`No blur box ${args.id}.`);
      }
      Object.assign(box, toBox({ ...asTool(box), ...args }, box.id));
      await writeEdit(edit);
      return { text: `Updated ${box.id}: ${JSON.stringify(asTool(box))}` };
    },
  },
  {
    name: "blur_remove",
    description: "Remove a blur box by its id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run(args, edit) {
      const before = (edit.blurs ?? []).length;
      edit.blurs = (edit.blurs ?? []).filter((b) => b.id !== args.id);
      await writeEdit(edit);
      return { text: before === edit.blurs.length ? `No blur box ${args.id}.` : `Removed ${args.id}.` };
    },
  },
  {
    name: "check",
    description:
      "Check the blur boxes: the same contact sheet as look, with every box drawn solid where it shows. Use small steps (0.25s) over the whole stretch you hid, and fix any frame where something readable shows outside a box.",
    inputSchema: { type: "object", properties: RANGE, required: ["from_s", "to_s"] },
    async run(args, edit) {
      return sheet(edit, { ...readRange(args, edit), boxes: edit.blurs ?? [] });
    },
  },
];

/** A box as the tools speak about it: seconds, fractions rounded. */
function asTool(box) {
  return {
    id: box.id,
    from_s: round(box.startMs / 1000, 2),
    to_s: round(box.endMs / 1000, 2),
    x: round(box.x),
    y: round(box.y),
    w: round(box.w),
    h: round(box.h),
    ...(box.label ? { label: box.label } : {}),
  };
}

/** A box as Castfy stores it (remotion/blur.tsx BlurBox): ms, fractions. */
function toBox(args, id) {
  const x = clamp(args.x, 0, 1);
  const y = clamp(args.y, 0, 1);
  const startMs = Math.round(Math.max(0, Number(args.from_s)) * 1000);
  const endMs = Math.round(Number(args.to_s) * 1000);
  if (!(endMs > startMs)) {
    throw new Error("to_s must be after from_s.");
  }
  return {
    id,
    startMs,
    endMs,
    x,
    y,
    w: clamp(args.w, 0.005, 1 - x),
    h: clamp(args.h, 0.005, 1 - y),
    ...(args.label ? { label: String(args.label).slice(0, 120) } : {}),
  };
}

// --- MCP over stdio: one JSON-RPC message per line --------------------------

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "castfy_edit", version: "1.0.0" },
      },
    });
  }
  if (method === "tools/list") {
    return send({
      id,
      result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
    });
  }
  if (method === "tools/call") {
    const tool = TOOLS.find((t) => t.name === params?.name);
    try {
      if (!tool) {
        throw new Error(`Unknown tool ${params?.name}.`);
      }
      const out = await tool.run(params?.arguments ?? {}, await readEdit());
      const content = [{ type: "text", text: out.text }];
      if (out.image) {
        content.push({ type: "image", data: out.image.toString("base64"), mimeType: "image/png" });
      }
      return send({ id, result: { content } });
    } catch (error) {
      return send({ id, result: { content: [{ type: "text", text: String(error?.message ?? error) }], isError: true } });
    }
  }
  if (method === "ping") {
    return send({ id, result: {} });
  }
  if (id !== undefined) {
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

// Calls are answered in order, so a sheet and the box it shows stay consistent.
let queue = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) {
    return;
  }
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  queue = queue.then(() => handle(msg)).catch(() => {});
});
