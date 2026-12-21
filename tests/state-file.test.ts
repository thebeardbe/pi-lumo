import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readState, writeState } from "../src/lumo-core.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-lumo-state-test-"));
}

test("a missing state file is the normal first-run case", () => {
  const dir = tempDir();
  try {
    assert.deepEqual(readState(join(dir, "missing.json")), {});
    assert.deepEqual(readState(join(dir, "nested", "missing.json")), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state file round-trips all fields and creates missing parent directories", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "nested", "deeper", "lumo.json");
    const state = {
      selected: 262144,
      selectedAt: "2026-12-21T00:00:00.000Z",
      detected: 131072,
      updatedAt: "2026-12-21T00:00:00.000Z",
      probedAt: "2026-12-20T12:00:00.000Z",
      probeOutcome: "limit" as const,
    };
    assert.equal(writeState(path, state), true);
    assert.deepEqual(readState(path), state);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).selected, 262144);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state file round-trips every supported probe outcome", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "lumo.json");
    for (const probeOutcome of ["limit", "accepted", "failed"] as const) {
      const state = { probeOutcome, probedAt: "2026-12-21T01:02:03.000Z" };
      assert.equal(writeState(path, state), true);
      assert.deepEqual(readState(path), state);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writing replaces the previous contents and leaves no temporary file behind", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "lumo.json");
    assert.equal(writeState(path, { selected: 524288, detected: 262144 }), true);
    assert.equal(writeState(path, { selected: 131072 }), true);
    assert.deepEqual(readState(path), { selected: 131072 });
    assert.deepEqual(readdirSync(dir), ["lumo.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tolerates older state files with fewer fields", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "lumo.json");
    writeFileSync(path, JSON.stringify({ selected: 262144 }));
    assert.deepEqual(readState(path), { selected: 262144 });
    writeFileSync(path, JSON.stringify({ detected: 131072 }));
    assert.deepEqual(readState(path), { detected: 131072 });
    writeFileSync(path, JSON.stringify({}));
    assert.deepEqual(readState(path), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ignores invalid and unknown persisted fields", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "lumo.json");
    writeFileSync(
      path,
      JSON.stringify({
        selected: "huge",
        selectedAt: "not-a-date",
        detected: 262144,
        updatedAt: 42,
        probedAt: "not-a-date",
        probeOutcome: "maybe",
        extra: true,
      }),
    );
    assert.deepEqual(readState(path), { detected: 262144 });

    writeFileSync(
      path,
      JSON.stringify({ selected: 5, detected: 10000001, probeOutcome: "accepted", probedAt: "" }),
    );
    assert.deepEqual(readState(path), { probeOutcome: "accepted" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt JSON is reported and treated as empty without throwing", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "lumo.json");
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  try {
    writeFileSync(path, "{ not json");
    assert.deepEqual(readState(path), {});
    writeFileSync(path, "");
    assert.deepEqual(readState(path), {});
    assert.ok(logs.length >= 2);
    assert.ok(logs.every((line) => line.includes("ignoring corrupt")));
  } finally {
    console.error = originalError;
  }
});

test("valid JSON that is not an object is treated as empty", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "lumo.json");
    for (const raw of ["[1,2,3]", "null", "42", '"text"']) {
      writeFileSync(path, raw);
      assert.deepEqual(readState(path), {});
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeState reports failure and removes its temporary file when the rename fails", () => {
  const dir = tempDir();
  try {
    const target = join(dir, "lumo.json");
    mkdirSync(target); // rename(file, directory) fails on POSIX
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let ok: boolean;
    try {
      ok = writeState(target, { selected: 262144 });
    } finally {
      console.error = originalError;
    }
    assert.equal(ok, false);
    assert.deepEqual(readdirSync(dir), ["lumo.json"]);
    assert.ok(logs.some((line) => line.includes("could not write")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeState reports failure when the parent path is a file", () => {
  const dir = tempDir();
  try {
    const parent = join(dir, "not-a-directory");
    writeFileSync(parent, "file");
    const path = join(parent, "lumo.json");
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let ok: boolean;
    try {
      ok = writeState(path, { selected: 262144 });
    } finally {
      console.error = originalError;
    }
    assert.equal(ok, false);
    assert.equal(readFileSync(parent, "utf8"), "file");
    assert.deepEqual(readdirSync(dir), ["not-a-directory"]);
    assert.ok(logs.some((line) => line.includes("could not write")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
