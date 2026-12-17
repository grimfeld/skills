// A per-user folder only its owner can open, shared by the builder marker (skills/build-spec/scripts/builder-marker.mjs)
// and the owner hooks (scripts/owner-hooks.mjs), which both keep session state in /tmp.
//
// privateDirProblem(dir, { create }) makes the folder 0700 when `create` is set and it is missing, tightens an existing
// one of this user's to 0700, and returns null once it is safe. It returns why the folder can't be trusted instead:
// missing (without `create`), a symlink, not a folder, owned by another user, or an error. On Windows (no uid) only the
// symlink and folder checks apply.

import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";

export function privateDirProblem(dir, { create }) {
  try {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    else if (!existsSync(dir)) return `${dir} doesn't exist`;
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) return `${dir} is a symlink`;
    if (!st.isDirectory()) return `${dir} is not a folder`;
    if (typeof process.getuid === "function") {
      if (st.uid !== process.getuid()) return `${dir} is owned by uid ${st.uid}, not this user (${process.getuid()})`;
      if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    }
    return null;
  } catch (error) {
    return `${dir}: ${error.message}`;
  }
}
