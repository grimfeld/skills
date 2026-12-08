#!/usr/bin/env node
// Turns build-spec's recorded Playwright run into the PR's demo: a captioned GIF and an MP4.
//
//   node demo-video.mjs make <video.webm> <steps.json> <outdir>
//     steps.json is a JSON array, in step order, of {"caption": "<step text>", "start": <s>, "end": <s>},
//     the seconds into the video each step runs. Writes <outdir>/demo.gif (at most 60 s, 1280 wide,
//     10 fps, each step's caption, cut to MAX_CAPTION characters, shown while it runs) and
//     <outdir>/demo.mp4 (the same, H.264), with ffmpeg, and prints {"gif": "<path>", "mp4": "<path>"}.
//     A GIF over 10 MB is made once more at 6 fps and 960 wide; still over, it fails.
//
//   On failure it exits 1 with one line on stderr starting `demo-video: ` (`demo-video: ffmpeg
//   missing` when there is no ffmpeg on PATH) and leaves no demo.gif or demo.mp4 behind.
//
// ffmpeg runs with argument arrays (gifArgs, mp4Args), never through a shell.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_SECONDS = 60;
export const WIDTH = 1280;
export const FPS = 10;
export const GIF_MAX_BYTES = 10 * 1024 * 1024;
// The GIF's settings, in order: a GIF over GIF_MAX_BYTES is made once more with the next one.
export const GIF_ATTEMPTS = [{ fps: FPS, width: WIDTH }, { fps: 6, width: 960 }];

// What to do with a GIF of `bytes` made at GIF_ATTEMPTS[attempt]: "ok", "retry" (smaller), or
// "too big" when no smaller attempt is left.
export function gifVerdict(bytes, attempt) {
  if (bytes <= GIF_MAX_BYTES) return "ok";
  return attempt + 1 < GIF_ATTEMPTS.length ? "retry" : "too big";
}

export class DemoVideoError extends Error {}
const fail = (msg) => { throw new DemoVideoError(msg); };

// The levels ffmpeg reads a drawtext text= value at, each escaping the characters it takes as special.
const escapeLevel = (special) => (s) => s.replace(special, "\\$&");
// A caption as one trimmed line: line breaks become spaces.
const oneLine = (s) => String(s).replace(/\r?\n/g, " ").trim();
const expansion = escapeLevel(/[\\%]/g);
const optionValue = escapeLevel(/[\\':]/g);
const filtergraph = escapeLevel(/[\\'[\],;]/g);
// Innermost first: the order the comment below lists them.
const DRAWTEXT_LEVELS = [expansion, optionValue, filtergraph];

// A caption as drawtext's text= value inside a filtergraph, escaped at each level ffmpeg reads it:
// drawtext's own expansion (\ %), the filter's option value (\ ' :), the filtergraph (\ ' [ ] , ;).
// Line breaks become spaces: a caption is one line.
export function escapeDrawtext(text) {
  const line = oneLine(text);
  return DRAWTEXT_LEVELS.reduce((s, level) => level(s), line);
}

function checkSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) fail("steps must be a non-empty JSON array of {caption, start, end}");
  steps.forEach((s, i) => {
    const at = `step ${i + 1}`;
    if (!s || typeof s !== "object") fail(`${at} is not an object`);
    if (typeof s.caption !== "string") fail(`${at}: caption must be a string`);
    if (![s.start, s.end].every((t) => typeof t === "number" && Number.isFinite(t))) fail(`${at}: start and end must be numbers of seconds`);
    if (s.start < 0 || s.end <= s.start) fail(`${at}: needs 0 <= start < end`);
  });
}

// The longest caption, in characters, that fits the narrower 960-wide GIF at fontsize 28 (about
// 16 px a character, plus the box's border). A longer one is cut and ends with "…".
export const MAX_CAPTION = 56;
const fit = (caption) => {
  const chars = [...oneLine(caption)];
  return chars.length <= MAX_CAPTION ? chars.join("") : `${chars.slice(0, MAX_CAPTION - 1).join("").trimEnd()}…`;
};

// One drawtext per step, its caption (cut to fit, then escaped) shown from its start to its end
// second, at the bottom.
function captions(steps) {
  checkSteps(steps);
  return steps
    .map((s) => `drawtext=text=${escapeDrawtext(fit(s.caption))}:fontsize=28:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12:x=(w-text_w)/2:y=h-text_h-36:enable='between(t,${s.start},${s.end})'`)
    .join(",");
}

// ffmpeg's arguments (no shell) for the GIF: at most MAX_SECONDS, `width` wide, `fps` frames a
// second, a palette made from the run itself, and each step's caption.
export function gifArgs({ video, steps, out, fps = FPS, width = WIDTH }) {
  const graph = `fps=${fps},scale=${width}:-2:flags=lanczos,${captions(steps)},split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5`;
  return ["-y", "-v", "error", "-t", String(MAX_SECONDS), "-i", video, "-filter_complex", graph, "-loop", "0", out];
}

// ffmpeg's arguments (no shell) for the MP4: the same cap, width and captions, H.264 in yuv420p
// with its index up front, so a browser plays it as it downloads. No sound.
export function mp4Args({ video, steps, out }) {
  return ["-y", "-v", "error", "-t", String(MAX_SECONDS), "-i", video, "-vf", `scale=${WIDTH}:-2,${captions(steps)}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", out];
}

function ffmpeg(args, name) {
  const r = spawnSync("ffmpeg", args, { encoding: "utf8", maxBuffer: 1 << 24 });
  if (r.status !== 0) {
    const last = String(r.stderr || r.error?.message || `exit ${r.status}`).trim().split("\n").pop();
    fail(`ffmpeg failed making ${name}: ${last}`);
  }
}

// Makes demo.gif and demo.mp4 in outdir; returns their paths. Removes both when it fails.
export function make({ video, steps, outdir }) {
  const gif = resolve(outdir, "demo.gif");
  const mp4 = resolve(outdir, "demo.mp4");
  // mp4Args checks the steps, so bad steps fail here, before any side effect.
  const mp4Command = mp4Args({ video, steps, out: mp4 });
  if (!existsSync(video) || !statSync(video).isFile()) fail(`no video at ${video}`);
  // The one ffmpeg-missing check: it fails fast, before outdir is touched.
  const r = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  if (r.error?.code === "ENOENT") fail("ffmpeg missing");
  mkdirSync(outdir, { recursive: true });
  try {
    for (let attempt = 0; ; attempt++) {
      ffmpeg(gifArgs({ video, steps, out: gif, ...GIF_ATTEMPTS[attempt] }), "demo.gif");
      const verdict = gifVerdict(statSync(gif).size, attempt);
      if (verdict === "ok") break;
      if (verdict === "too big") fail(`demo.gif is over ${GIF_MAX_BYTES / 1024 / 1024} MB even at ${GIF_ATTEMPTS[attempt].fps} fps and ${GIF_ATTEMPTS[attempt].width} wide`);
    }
    ffmpeg(mp4Command, "demo.mp4");
  } catch (e) {
    for (const f of [gif, mp4]) rmSync(f, { force: true });
    throw e;
  }
  return { gif, mp4 };
}

const USAGE = "usage: demo-video.mjs make <video.webm> <steps.json> <outdir>";

function main(argv) {
  try {
    const [cmd, video, stepsFile, outdir, ...extra] = argv;
    if (cmd !== "make" || !outdir || extra.length) fail(USAGE);
    let steps;
    try {
      steps = JSON.parse(readFileSync(stepsFile, "utf8"));
    } catch (e) {
      fail(`can't read the steps ${stepsFile}: ${e.message}`);
    }
    process.stdout.write(`${JSON.stringify(make({ video, steps, outdir }))}\n`);
    return 0;
  } catch (e) {
    const msg = e instanceof DemoVideoError ? e.message : `unexpected error: ${e?.message ?? e}`;
    process.stderr.write(`demo-video: ${msg.replace(/\s*\n\s*/g, " ")}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
