import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function workflow(name) {
  return readFileSync(
    new URL(`../../../.github/workflows/${name}.yml`, import.meta.url),
    "utf8",
  );
}

test("branch pushes and pull requests only run checks, never release", () => {
  const ci = workflow("kami-ci");
  assert.match(ci, /^  push:\n    branches: \[kami\/main\]$/m);
  assert.match(ci, /^  pull_request:$/m);
  assert.doesNotMatch(ci, /secrets\.|publish-release|release\.py/);
});

test("only v* tags or a manual run start a release", () => {
  const release = workflow("kami-release");
  const push = release.match(/^  push:\n((?: {4}.+\n)+)/m)?.[1];
  assert.equal(push, '    tags: ["v*"]\n');
  assert.doesNotMatch(release, /branches:|pull_request:/);
  assert.match(release, /^  workflow_dispatch:$/m);
});
