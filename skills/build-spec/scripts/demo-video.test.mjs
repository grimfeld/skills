// node --test skills/build-spec/scripts/demo-video.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeDrawtext, gifArgs, mp4Args, gifVerdict, GIF_MAX_BYTES, GIF_ATTEMPTS, MAX_CAPTION, DemoVideoError } from "./demo-video.mjs";

test("escapeDrawtext escapes a caption for drawtext inside a filtergraph", () => {
  assert.equal(escapeDrawtext("Click Save"), "Click Save");
  // Each level: drawtext's expansion (\ %), the option value (\ ' :), the filtergraph (\ ' [ ] , ;).
  assert.equal(escapeDrawtext("50%"), "50\\\\\\\\%");
  assert.equal(escapeDrawtext("a:b"), "a\\\\:b");
  assert.equal(escapeDrawtext("a,b;c[d]"), "a\\,b\\;c\\[d\\]");
  assert.equal(escapeDrawtext("it's"), "it\\\\\\'s");
  assert.equal(escapeDrawtext("C:\\x"), "C\\\\:\\\\\\\\\\\\\\\\x");
  assert.equal(escapeDrawtext("one\ntwo\r\n"), "one two");
});

const steps = [
  { caption: "Open the form", start: 0, end: 2.5 },
  { caption: "Type 50%, then Save", start: 2.5, end: 6 },
];
const arg = (args, flag) => args[args.indexOf(flag) + 1];

test("gifArgs caps the GIF at 60 s, scales it to 1280 wide at 10 fps, and builds a palette", () => {
  const args = gifArgs({ video: "/r/run.webm", steps, out: "/o/demo.gif" });
  assert.ok(args.every((a) => typeof a === "string"));
  assert.equal(arg(args, "-t"), "60");
  assert.equal(arg(args, "-i"), "/r/run.webm");
  assert.ok(args.indexOf("-t") < args.indexOf("-i"), "the cap limits what is read");
  assert.equal(args.at(-1), "/o/demo.gif");
  const graph = arg(args, "-filter_complex");
  assert.match(graph, /^fps=10,scale=1280:-2:flags=lanczos,/);
  assert.match(graph, /split\[a\]\[b\];\[a\]palettegen[^;]*\[p\];\[b\]\[p\]paletteuse/);
});

test("gifArgs takes a smaller fps and width for the retry", () => {
  const graph = arg(gifArgs({ video: "v.webm", steps, out: "d.gif", fps: 6, width: 960 }), "-filter_complex");
  assert.match(graph, /^fps=6,scale=960:-2:/);
});

test("each step is one drawtext caption, shown only between its start and end", () => {
  for (const args of [gifArgs({ video: "v", steps, out: "d.gif" }), mp4Args({ video: "v", steps, out: "d.mp4" })]) {
    const graph = arg(args, args.includes("-vf") ? "-vf" : "-filter_complex");
    const captions = graph.match(/drawtext=[^,]*(?:\\,[^,]*)*enable='between\(t,[^)]*\)'/g);
    assert.equal(captions.length, 2, graph);
    assert.match(captions[0], /^drawtext=text=Open the form:.*enable='between\(t,0,2\.5\)'$/);
    assert.match(captions[1], /^drawtext=text=Type 50\\\\\\\\%\\, then Save:.*enable='between\(t,2\.5,6\)'$/);
  }
});

test("a long caption is cut to MAX_CAPTION characters, ending with …, so it fits the 960-wide retry", () => {
  // At fontsize 28 a character is about 16 px wide: MAX_CAPTION of them, plus the box's border, fit in 960.
  assert.ok(MAX_CAPTION * 16 + 24 <= 960, String(MAX_CAPTION));
  const long = "Click the Save button and watch the toast confirm that the record was stored";
  const exact = "x".repeat(MAX_CAPTION);
  const two = [{ caption: long, start: 0, end: 1 }, { caption: exact, start: 1, end: 2 }];
  for (const args of [gifArgs({ video: "v", steps: two, out: "d.gif" }), mp4Args({ video: "v", steps: two, out: "d.mp4" })]) {
    const graph = arg(args, args.includes("-vf") ? "-vf" : "-filter_complex");
    const texts = [...graph.matchAll(/drawtext=text=(.*?):fontsize=/g)].map((m) => m[1]);
    assert.deepEqual(texts, [`${long.slice(0, MAX_CAPTION - 1).trimEnd()}…`, exact]);
    assert.ok([...texts[0]].length <= MAX_CAPTION);
  }
  // Cut before escaping, so an escape is never split.
  const cut = `${"a".repeat(MAX_CAPTION - 2)}:`;
  const graph = arg(gifArgs({ video: "v", steps: [{ caption: `${cut}bcd`, start: 0, end: 1 }], out: "d.gif" }), "-filter_complex");
  assert.ok(graph.includes(`drawtext=text=${escapeDrawtext(`${cut}…`)}:fontsize=`), graph);
});

test("mp4Args makes a 60 s, 1280-wide H.264 MP4 that plays in browsers", () => {
  const args = mp4Args({ video: "/r/run.webm", steps, out: "/o/demo.mp4" });
  assert.ok(args.every((a) => typeof a === "string"));
  assert.equal(arg(args, "-t"), "60");
  assert.ok(args.indexOf("-t") < args.indexOf("-i"));
  assert.equal(arg(args, "-i"), "/r/run.webm");
  assert.match(arg(args, "-vf"), /^scale=1280:-2,drawtext=/);
  assert.equal(arg(args, "-c:v"), "libx264");
  assert.equal(arg(args, "-pix_fmt"), "yuv420p");
  assert.equal(arg(args, "-movflags"), "+faststart");
  assert.ok(args.includes("-an"));
  assert.equal(args.at(-1), "/o/demo.mp4");
});

test("a GIF over 10 MB is made once more, smaller, and fails when still over", () => {
  assert.equal(GIF_MAX_BYTES, 10 * 1024 * 1024);
  assert.deepEqual(GIF_ATTEMPTS[0], { fps: 10, width: 1280 });
  assert.equal(GIF_ATTEMPTS.length, 2);
  assert.ok(GIF_ATTEMPTS[1].fps < GIF_ATTEMPTS[0].fps && GIF_ATTEMPTS[1].width < GIF_ATTEMPTS[0].width);
  assert.equal(gifVerdict(3_000_000, 0), "ok");
  assert.equal(gifVerdict(10 * 1024 * 1024, 0), "ok");
  assert.equal(gifVerdict(10 * 1024 * 1024 + 1, 0), "retry");
  assert.equal(gifVerdict(9_000_000, 1), "ok");
  assert.equal(gifVerdict(11_000_000, 1), "too big");
});

// The CLI, against a fake ffmpeg on PATH: it logs each call and writes its output file, a GIF of
// the next size in FAKE_GIF_SIZES (bytes), or exits 1 when FAKE_FAIL is set.
const script = join(dirname(fileURLToPath(import.meta.url)), "demo-video.mjs");
function cli({ fake = true, sizes = [1000], failing = false, steps: s = steps, video = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "demo-video-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls.log");
  if (fake) {
    const ffmpeg = join(bin, "ffmpeg");
    writeFileSync(ffmpeg, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "-version") process.exit(0);
if (process.env.FAKE_FAIL) { process.stderr.write("Error opening input\\nInvalid data found\\n"); process.exit(1); }
const out = args.at(-1);
const gifs = fs.readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter((l) => l.endsWith('.gif"]')).length;
fs.writeFileSync(out, "");
fs.truncateSync(out, out.endsWith(".gif") ? Number(process.env.FAKE_GIF_SIZES.split(",")[gifs - 1]) : 100);
`);
    chmodSync(ffmpeg, 0o755);
  }
  const webm = join(dir, "run.webm");
  if (video) writeFileSync(webm, "webm");
  const stepsFile = join(dir, "steps.json");
  writeFileSync(stepsFile, typeof s === "string" ? s : JSON.stringify(s));
  const out = join(dir, "out");
  const env = { PATH: bin, FAKE_GIF_SIZES: sizes.join(","), ...(failing ? { FAKE_FAIL: "1" } : {}) };
  const r = spawnSync(process.execPath, [script, "make", webm, stepsFile, out], { encoding: "utf8", env });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((a) => a[0] !== "-version") : [];
  return { ...r, out, calls };
}
const MB = 1024 * 1024;

test("make writes demo.gif and demo.mp4 into the folder and prints their paths", () => {
  const r = cli();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { gif: join(r.out, "demo.gif"), mp4: join(r.out, "demo.mp4") });
  assert.deepEqual(r.calls.map((a) => a.at(-1)), [join(r.out, "demo.gif"), join(r.out, "demo.mp4")]);
  assert.match(r.calls[0][r.calls[0].indexOf("-filter_complex") + 1], /drawtext=text=Open the form/);
});

test("make retries a GIF over 10 MB once, smaller, and keeps the smaller one", () => {
  const r = cli({ sizes: [11 * MB, 4 * MB] });
  assert.equal(r.status, 0, r.stderr);
  const gifs = r.calls.filter((a) => a.at(-1).endsWith(".gif"));
  assert.equal(gifs.length, 2);
  assert.match(gifs[1][gifs[1].indexOf("-filter_complex") + 1], /^fps=6,scale=960:/);
  assert.equal(statSync(join(r.out, "demo.gif")).size, 4 * MB);
});

const oneLine = (r, re) => {
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^demo-video: [^\n]+\n$/);
  assert.match(r.stderr, re);
};

test("make fails with one line when the GIF is still over 10 MB, and leaves no demo files", () => {
  const r = cli({ sizes: [11 * MB, 11 * MB] });
  oneLine(r, /demo\.gif is over 10 MB/);
  assert.equal(existsSync(join(r.out, "demo.gif")), false);
  assert.equal(existsSync(join(r.out, "demo.mp4")), false);
});

test("make fails with one line when ffmpeg is missing", () => {
  const r = cli({ fake: false });
  oneLine(r, /^demo-video: ffmpeg missing\n$/);
  assert.equal(existsSync(r.out), false, "it fails before the output folder is made");
});

test("make fails with one line when ffmpeg fails, naming its last error line", () => {
  oneLine(cli({ failing: true }), /^demo-video: ffmpeg failed making demo\.gif: Invalid data found\n$/);
});

test("make fails with one line on a missing video, bad steps or bad usage, before running ffmpeg", () => {
  const missing = cli({ video: false });
  oneLine(missing, /no video at/);
  assert.equal(missing.calls.length, 0);
  oneLine(cli({ steps: "{" }), /can't read the steps/);
  const badSteps = cli({ steps: [{ caption: "a", start: 3, end: 1 }] });
  oneLine(badSteps, /step 1/);
  assert.equal(existsSync(badSteps.out), false, "bad steps fail before the output folder is made");
  const usage = spawnSync(process.execPath, [script, "make", "a.webm"], { encoding: "utf8" });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /^demo-video: usage/);
});

test("steps must be a non-empty list of {caption, start, end} with 0 <= start < end", () => {
  const bad = [[], "x", [{ caption: 1, start: 0, end: 1 }], [{ caption: "a", start: -1, end: 1 }], [{ caption: "a", start: 2, end: 2 }], [{ caption: "a", start: 0, end: "1" }], [null]];
  for (const s of bad) assert.throws(() => gifArgs({ video: "v", steps: s, out: "d.gif" }), DemoVideoError, JSON.stringify(s));
  for (const s of bad) assert.throws(() => mp4Args({ video: "v", steps: s, out: "d.mp4" }), DemoVideoError, JSON.stringify(s));
});
