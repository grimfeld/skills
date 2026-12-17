// node --test skills/shift/scripts/statuses.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { SHIFT_ENDING_STATUSES, shiftInFlight, trustedStatuses } from "./statuses.mjs";

const marked = (json, created_at, author_association = "OWNER") => ({ body: `<!-- night-shift ${JSON.stringify(json)} -->\ntext`, created_at, author_association });

test("trusted statuses: write-access comments, oldest first; older comments' shift and record fields ignored", () => {
  const all = trustedStatuses({ comments: [
    marked({ status: "ready", pr: 4 }, "2026-12-08T12:00:00Z"),
    marked({ status: "dispatched", shift: "day", host: "mac", record: { id: "r1", log: "~/l" } }, "2026-12-08T10:00:00Z"),
    marked({ status: "dispatched", shift: "shift", session: "s9" }, "2026-12-08T13:00:00Z", "NONE"),
    { body: "<!-- night-shift {oops} -->", created_at: "2026-12-08T14:00:00Z", author_association: "OWNER" },
  ] });
  assert.deepEqual(all.map((s) => [s.status, s.host, s.session, s.pr, s.shift, s.record]), [
    ["dispatched", "mac", null, null, undefined, undefined],
    ["ready", "cloud", null, 4, undefined, undefined],
  ]);
});

test("shift in flight: a dispatch is in flight until any later ending status", () => {
  const d = marked({ status: "dispatched", shift: "shift", session: "s1" }, "2026-12-08T10:00:00Z");
  const after = (status) => ({ comments: [d, marked({ status }, "2026-12-08T11:00:00Z")] });
  assert.deepEqual(SHIFT_ENDING_STATUSES, ["ready", "stuck", "environment", "no-feedback", "not-started"]);
  assert.equal(shiftInFlight({ comments: [d] }).session, "s1");
  for (const status of SHIFT_ENDING_STATUSES) assert.equal(shiftInFlight(after(status)), null, status);
  assert.notEqual(shiftInFlight(after("building")), null);
});
