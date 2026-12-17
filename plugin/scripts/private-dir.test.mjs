import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, chownSync, mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateDirProblem } from "./private-dir.mjs";

const parent = () => mkdtempSync(join(tmpdir(), "private-dir-"));
const posix = typeof process.getuid === "function";

test("creates a missing folder 0700 only when asked to", () => {
  const dir = join(parent(), "state");
  assert.match(privateDirProblem(dir, { create: false }), /doesn't exist/);
  assert.equal(privateDirProblem(dir, { create: true }), null);
  if (posix) assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("tightens an existing folder of this user's that others could open", { skip: !posix }, () => {
  const dir = join(parent(), "wide");
  mkdirSync(dir);
  chmodSync(dir, 0o777);
  assert.equal(privateDirProblem(dir, { create: true }), null);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  chmodSync(dir, 0o755);
  assert.equal(privateDirProblem(dir, { create: false }), null);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("refuses a symlink, leaving its target as it was", { skip: !posix }, () => {
  const real = join(parent(), "real");
  mkdirSync(real);
  chmodSync(real, 0o777);
  const link = join(parent(), "link");
  symlinkSync(real, link);
  assert.match(privateDirProblem(link, { create: true }), /symlink/);
  assert.equal(statSync(real).mode & 0o777, 0o777);
});

test("refuses a file", () => {
  const file = join(parent(), "file");
  writeFileSync(file, "");
  assert.match(privateDirProblem(file, { create: true }), /not a folder|EEXIST|ENOTDIR/);
});

test("refuses a folder another user owns", { skip: !posix || process.getuid() !== 0 }, () => {
  const dir = join(parent(), "theirs");
  mkdirSync(dir, { mode: 0o777 });
  chownSync(dir, 4242, 4242);
  assert.match(privateDirProblem(dir, { create: true }), /owned by uid 4242/);
});
