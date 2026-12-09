import assert from "node:assert/strict";
import test from "node:test";
import { createEphemeralCleanup, isValidSessionId } from "../server/ephemeral-cleanup.ts";

const launch = { command: "agy", args: ["acp", "--disable-telemetry"], env: { PATH: "/bin" } };

test("isValidSessionId accepts safe ids and rejects dangerous ones", () => {
  assert.ok(isValidSessionId("native-session"));
  assert.ok(isValidSessionId("550e8400-e29b-41d4-a716-446655440000"));
  assert.ok(isValidSessionId("abc123_"));
  assert.equal(isValidSessionId(""), false);
  assert.equal(isValidSessionId("has spaces"), false);
  assert.equal(isValidSessionId("has;semicolon"), false);
  assert.equal(isValidSessionId("$(whoami)"), false);
  assert.equal(isValidSessionId("../escape"), false);
  assert.equal(isValidSessionId(null), false);
  assert.equal(isValidSessionId(123), false);
});

test("createEphemeralCleanup schedules and deduplicates cleanups", async () => {
  const calls: string[] = [];
  const cleanup = createEphemeralCleanup({
    launch,
    runClean: async (_command, args) => {
      assert.deepEqual(args.slice(0, 3), ["conversations", "clean", "--yes"]);
      calls.push(args[3]!);
      return { stdout: "", stderr: "" };
    },
  });

  await Promise.all([cleanup.schedule("a"), cleanup.schedule("a"), cleanup.schedule("b")]);
  assert.deepEqual(calls.sort(), ["a", "b"]);
  assert.ok(cleanup.has("a"));
  assert.ok(cleanup.has("b"));

  await cleanup.dispose();
});

test("createEphemeralCleanup retries on failure then warns and moves on", async () => {
  const calls: string[] = [];
  const warnings: string[] = [];
  const cleanup = createEphemeralCleanup({
    launch,
    retries: 2,
    baseDelayMs: 5,
    runClean: async (_command, args) => {
      assert.deepEqual(args.slice(0, 3), ["conversations", "clean", "--yes"]);
      calls.push(args[3]!);
      throw new Error("locked");
    },
    logger: { warn: (message: string) => warnings.push(message) },
  });

  await cleanup.schedule("fail-once");
  assert.equal(calls.length, 3); // initial + 2 retries
  assert.equal(calls.every((id) => id === "fail-once"), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /fail-once/);

  await cleanup.dispose();
});

test("createEphemeralCleanup recovers after a transient failure", async () => {
  let attempts = 0;
  const cleanup = createEphemeralCleanup({
    launch,
    retries: 2,
    baseDelayMs: 5,
    runClean: async () => {
      attempts += 1;
      if (attempts < 2) throw new Error("busy");
      return { stdout: "", stderr: "" };
    },
  });

  await cleanup.schedule("transient");
  assert.equal(attempts, 2);

  await cleanup.dispose();
});

test("createEphemeralCleanup rejects invalid ids on schedule", async () => {
  const cleanup = createEphemeralCleanup({ launch, runClean: async () => ({ stdout: "", stderr: "" }) });
  await assert.rejects(cleanup.schedule("bad id"));
  await assert.rejects(cleanup.schedule(""));
  await cleanup.dispose();
});

test("createEphemeralCleanup serializes concurrent cleanups", async () => {
  const overlapping = new Set<string>();
  let maxOverlap = 0;
  const cleanup = createEphemeralCleanup({
    launch,
    runClean: async (_command, args) => {
      assert.deepEqual(args.slice(0, 3), ["conversations", "clean", "--yes"]);
      const id = args[3]!;
      overlapping.add(id);
      maxOverlap = Math.max(maxOverlap, overlapping.size);
      await new Promise((resolve) => setTimeout(resolve, 10));
      overlapping.delete(id);
      return { stdout: "", stderr: "" };
    },
  });

  await Promise.all([cleanup.schedule("x"), cleanup.schedule("y"), cleanup.schedule("z")]);
  assert.equal(maxOverlap, 1);
  await cleanup.dispose();
});

test("createEphemeralCleanup dispose stops accepting new work and waits for current task", async () => {
  let running = false;
  const cleanup = createEphemeralCleanup({
    launch,
    runClean: async () => {
      running = true;
      await new Promise((resolve) => setTimeout(resolve, 20));
      running = false;
      return { stdout: "", stderr: "" };
    },
  });

  const scheduled = cleanup.schedule("during-dispose");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(running, true);
  await cleanup.dispose();
  assert.equal(running, false);
  await scheduled; // should not hang
});

test("createEphemeralCleanup skips duplicate once an id has been cleaned", async () => {
  const calls: string[] = [];
  const cleanup = createEphemeralCleanup({
    launch,
    runClean: async (_command, args) => {
      assert.deepEqual(args.slice(0, 3), ["conversations", "clean", "--yes"]);
      calls.push(args[3]!);
      return { stdout: "", stderr: "" };
    },
  });

  await cleanup.schedule("once");
  assert.equal(calls.length, 1);
  await cleanup.schedule("once");
  assert.equal(calls.length, 1);
  assert.ok(cleanup.has("once"));
  await cleanup.dispose();
});

test("createEphemeralCleanup resolves the underlying agy executable through agy-bridge.mjs", async () => {
  const commands: string[] = [];
  const cleanup = createEphemeralCleanup({
    launch: {
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        "C:\\Users\\test\\.antigravity\\agy-bridge.mjs",
        "C:\\Users\\test\\AppData\\Local\\antigravity",
        "C:\\antigravity\\agy.exe",
        "acp",
        "--disable-telemetry",
      ],
      env: {},
    },
    runClean: async (command, args) => {
      assert.deepEqual(args.slice(0, 3), ["conversations", "clean", "--yes"]);
      assert.equal(args[3], "native-session-123");
      commands.push(command);
      return { stdout: "", stderr: "" };
    },
  });

  await cleanup.schedule("native-session-123");
  assert.deepEqual(commands, ["C:\\antigravity\\agy.exe"]);
  await cleanup.dispose();
});

test("createEphemeralCleanup bounds the cleaned history with FIFO eviction", async () => {
  const calls: string[] = [];
  const cleanup = createEphemeralCleanup({
    launch,
    runClean: async (_command, args) => {
      assert.deepEqual(args.slice(0, 3), ["conversations", "clean", "--yes"]);
      calls.push(args[3]!);
      return { stdout: "", stderr: "" };
    },
  });

  for (let i = 0; i < 1002; i++) {
    await cleanup.schedule(`id-${String(i).padStart(4, "0")}`);
  }
  // After cleanup, the oldest ids should have been evicted from the dedup set.
  assert.equal(cleanup.has("id-0000"), false);
  assert.equal(cleanup.has("id-0001"), false);
  assert.equal(cleanup.has("id-0002"), true);
  assert.equal(cleanup.has("id-1001"), true);
  await cleanup.dispose();
});
