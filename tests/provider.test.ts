import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { once, EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import type {
  ProviderEvent,
  ProviderPermissionRequest,
  ProviderPersistence,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { sanitizeAntigravityLaunch } from "../server/launch-guard.ts";
import { createAntigravityFormsProvider } from "../server/provider.ts";
import { runAcpProviderWithForms } from "../server/acp-forms.ts";
import { createUpstreamRegistration } from "../server/upstream/provider.ts";
import type { ExecCommandLike } from "../server/ephemeral-cleanup.ts";

const fixture = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
const workdir = fileURLToPath(new URL(".", import.meta.url)).replace(/[\\/]$/, "");
const emit = () => new EventEmitter({ captureRejections: true });
type Kind = ProviderEvent["type"];

async function setup(t: TestContext, provider: ProviderRegistration = createAntigravityFormsProvider()) {
  const connection = await provider.connect({
    launch: { command: process.execPath, args: [fixture], env: {} },
    versions: [1], capabilities: ["prompt.message", "permission", "session.persistence"],
  });
  t.after(() => connection.close());
  const events: ProviderEvent[] = [];
  const signal = emit();
  connection.onEvent((event) => { events.push(event); signal.emit("event"); });
  async function wait<K extends Kind>(type: K, predicate: (event: Extract<ProviderEvent, {type:K}>) => boolean = () => true) {
    const timeout = AbortSignal.timeout(4000);
    while (true) {
      const found = events.find((event) => event.type === type && predicate(event as Extract<ProviderEvent, {type:K}>));
      if (found) return found as Extract<ProviderEvent, {type:K}>;
      await once(signal, "event", { signal: timeout }).catch(() => {
        throw Error(`No ${type}. Events: ${JSON.stringify(events)}`);
      });
    }
  }
  const open = async (
    sessionId: string,
    resume: boolean | { persistence?: ProviderPersistence; systemPrompt?: string } = false,
  ) => {
    const persistence =
      typeof resume === "boolean"
        ? resume
          ? { version: 1, data: { sessionId: "native-session" } }
          : undefined
        : resume.persistence;
    const systemPrompt = typeof resume === "boolean" ? undefined : resume.systemPrompt;
    await connection.send({
      type: "session.open",
      sessionId,
      requestId: "open-" + sessionId,
      history: "skip",
      persistence,
      config: {
        cwd: workdir,
        env: { PASEO_FORM_TEST: sessionId },
        mcpServers: {},
        settings: {},
        persist: true,
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      },
    });
    await wait("session.ready", (event) => event.sessionId === sessionId);
  };
  const prompt = (sessionId: string, name: string) => connection.send({
    type: "session.prompt", sessionId, prompt: { clientMessageId: "prompt-" + name, delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: name }] } },
  });
  const question = (sessionId: string, since = 0) => wait("session.permission", (e) =>
    events.indexOf(e) >= since && e.sessionId === sessionId && e.request.kind === "question");
  const resolved = (sessionId: string, permissionId: string) => wait("session.permission_resolved", (e) =>
    e.sessionId === sessionId && e.permissionId === permissionId);
  const reply = async (sessionId: string, request: ProviderPermissionRequest, answers?: Record<string, string>) => {
    await connection.send({ type: "session.permission", sessionId, permissionId: request.id, response: answers ?
      { behavior: "allow", updatedInput: { ...request.input, answers } } : { behavior: "deny", message: "Dismissed by user" } });
  };
  return { connection, events, wait, open, prompt, question, resolved, reply };
}

function answers(request: ProviderPermissionRequest, text: string) {
  const items = request.input?.questions as unknown as Array<{ header: string; options: Array<{label: string}> }>;
  assert.equal(items.length, 2);
  assert.deepEqual(items[1].options, []);
  return { [items[0].header]: items[0].options[1].label, [items[1].header]: text };
}

test("the actual Paseo ACP adapter waits for the same RPC and continues the original turn", async (t) => {
  const { events, wait, open, prompt, question, resolved, reply } = await setup(t);
  await open("one");
  await prompt("one", "success");
  const { request } = await question("one");
  assert.equal(events.some((e) => e.type === "session.turn" && e.state !== "started"), false);
  await assert.rejects(reply("one", request, {}));
  assert.equal(events.some((e) => e.type === "session.permission_resolved"), false);
  await reply("one", request, answers(request, "保留这段说明"));
  await resolved("one", request.id);
  const done = await wait("session.prompt_result", (e) => e.clientMessageId === "prompt-success");
  assert.equal(done.result.type, "turn");
  await wait("session.turn", (e) => e.turnId === "acp:prompt-success" && e.state === "completed");
  const all = JSON.stringify(events);
  assert.match(all, /nativeRequestId/);
  assert.match(all, /保留这段说明/);
  assert.match(all, /change/);
  assert.match(all, /env.{1,8}one/);
  assert.ok(all.includes("antigravity-forms-provider"));
  await assert.rejects(reply("one", request, answers(request, "duplicate")));
});

test("equal ACP IDs in simultaneous sessions never cross routes and each answer is used once", async (t) => {
  const { events, wait, open, prompt, question, reply } = await setup(t);
  await Promise.all([open("first"), open("second")]);
  await Promise.all([prompt("first", "thread-a"), prompt("second", "thread-b")]);
  const first = (await question("first")).request;
  const second = (await question("second")).request;
  assert.notEqual(first.id, second.id);
  const concurrent = await Promise.allSettled([
    reply("first", second, answers(second, "wrong session")),
    reply("second", second, answers(second, "second only")),
    reply("second", second, answers(second, "second duplicate")),
  ]);
  assert.deepEqual(concurrent.map((r) => r.status), ["rejected", "fulfilled", "rejected"]);
  await reply("first", first);
  await wait("session.turn", (e) => e.sessionId === "first" && e.state === "completed");
  await wait("session.turn", (e) => e.sessionId === "second" && e.state === "completed");
  assert.match(JSON.stringify(events.filter((e) => "sessionId" in e && e.sessionId === "first")), /decline/);
  assert.doesNotMatch(JSON.stringify(events), /wrong session|second duplicate/);
});

test("a second real form in the same turn can be answered after the first", async (t) => {
  const { events, wait, open, prompt, question, reply } = await setup(t);
  await open("chain", true);
  await prompt("chain", "chained");
  const first = (await question("chain")).request;
  const next = events.length;
  await reply("chain", first, answers(first, "first"));
  const second = (await question("chain", next)).request;
  assert.notEqual(first.id, second.id);
  await reply("chain", second, answers(second, "second"));
  await wait("session.turn", (e) => e.turnId === "acp:prompt-chained" && e.state === "completed");
  assert.match(JSON.stringify(events), /follow-up/);
});

test("the built-in adapter retains its identity, launch and restoration with the form bridge enabled", async (t) => {
  const builtin = createUpstreamRegistration(runAcpProviderWithForms);
  assert.equal(builtin.id, "antigravity");
  assert.equal(builtin.label, "Antigravity");
  assert.deepEqual(builtin.command, ["agy", "acp", "--disable-telemetry"]);
  assert.ok(builtin.status);
  assert.ok(builtin.installation?.inspect);
  const { open, prompt, question, reply, wait } = await setup(t, builtin);
  await open("built-in", true);
  await prompt("built-in", "original-provider");
  const { request } = await question("built-in");
  await reply("built-in", request, answers(request, "原入口继续"));
  await wait("session.turn", (e) => e.sessionId === "built-in" && e.state === "completed");
});

test("the official ask_question wire shape renders two questions, with a selected and a write-in answer", async (t) => {
  const { events, open, prompt, question, reply, wait } = await setup(t);
  await open("official");
  await prompt("official", "official");
  const { request } = await question("official");
  const items = request.input?.questions as unknown as Array<{ header: string; allowOther: boolean; options: Array<{ label: string }> }>;
  assert.equal(items.length, 2);
  assert.ok(items.every((item) => item.allowOther));
  const mint = items[0].options.find(({ label }) => label.trim() === "Mint");
  assert.ok(mint);
  await reply("official", request, { [items[0].header]: mint.label, [items[1].header]: "为了测试中文" });
  await wait("session.turn", (e) => e.turnId === "acp:prompt-official" && e.state === "completed");
  const item = events.find((e) => e.type === "timeline.item" && e.item.type === "assistant_message");
  assert.ok(item?.type === "timeline.item" && item.item.type === "assistant_message");
  assert.deepEqual(JSON.parse(item.item.text).content, { q1: "1", q2_other: "为了测试中文" });
});

test("recognizes a CLI cancellation of an unanswered RPC and never accepts its stale card", async (t) => {
  const { open, prompt, question, reply, resolved, wait } = await setup(t);
  await open("withdraw");
  await prompt("withdraw", "withdraw");
  const { request } = await question("withdraw");
  await resolved("withdraw", request.id);
  await assert.rejects(reply("withdraw", request, answers(request, "stale")));
  await wait("session.turn", (e) => e.turnId === "acp:prompt-withdraw" && e.state === "completed");
});

test("interrupt clears pending forms, rejects a stale reply, and leaves the replacement turn usable", async (t) => {
  const { connection, events, wait, open, prompt, question, resolved, reply } = await setup(t);
  await open("cancel");
  await prompt("cancel", "stop-me");
  const { request } = await question("cancel");
  await connection.send({ type: "session.interrupt", sessionId: "cancel", requestId: "interrupt" });
  await resolved("cancel", request.id);
  await wait("session.turn", (e) => e.turnId === "acp:prompt-stop-me" && e.state !== "started");
  await assert.rejects(reply("cancel", request, answers(request, "stale text")));
  const next = events.length;
  await prompt("cancel", "again");
  const current = (await question("cancel", next)).request;
  assert.notEqual(current.id, request.id);
  await reply("cancel", current);
  await wait("session.turn", (e) => e.turnId === "acp:prompt-again" && e.state === "completed");
});

test("unsupported URL form declines, a terminal turn and process death both clear stale forms", async (t) => {
  const { events, wait, open, prompt, question, resolved, reply } = await setup(t);
  await open("unsupported");
  await open("terminal");
  await open("exit");
  await prompt("unsupported", "unsupported");
  await wait("session.turn", (e) => e.sessionId === "unsupported" && e.state === "completed");
  assert.match(JSON.stringify(events.filter((e) => "sessionId" in e && e.sessionId === "unsupported")), /decline/);
  assert.equal(events.some((e) => e.type === "session.permission" && e.sessionId === "unsupported"), false);
  for (const id of ["terminal", "exit"]) {
    await prompt(id, id);
    const { request } = await question(id);
    await resolved(id, request.id);
    await wait("session.turn", (e) => e.sessionId === id && e.state !== "started");
    await assert.rejects(reply(id, request));
  }
});

test("sends antigravity systemPrompt.append only on session/new and skips it on session/load", async (t) => {
  const { events, open, prompt, wait } = await setup(t);
  const cases: Array<{
    sessionId: string;
    options: { persistence?: ProviderPersistence; systemPrompt?: string };
    expected: { method: string; sessionId: string | null; antigravity: unknown };
  }> = [
    {
      sessionId: "open-new",
      options: { persistence: undefined, systemPrompt: "sys-v1" },
      expected: {
        method: "session/new",
        sessionId: null,
        antigravity: { systemPrompt: { append: "sys-v1" } },
      },
    },
    {
      sessionId: "open-modern-resume",
      options: { persistence: { version: 1, data: { sessionId: "native-session" } }, systemPrompt: "sys-v2" },
      expected: {
        method: "session/load",
        sessionId: "native-session",
        antigravity: null,
      },
    },
    {
      sessionId: "open-legacy-resume",
      options: { persistence: { version: 1, data: { conversationId: "legacy-conv" } }, systemPrompt: "sys-v2" },
      expected: {
        method: "session/load",
        sessionId: "legacy-conv",
        antigravity: null,
      },
    },
    {
      sessionId: "open-empty-persistence",
      options: { persistence: { version: 1, data: {} }, systemPrompt: "sys-v1" },
      expected: {
        method: "session/new",
        sessionId: null,
        antigravity: { systemPrompt: { append: "sys-v1" } },
      },
    },
  ];

  for (const testCase of cases) {
    await open(testCase.sessionId, testCase.options);
    await prompt(testCase.sessionId, "inspect-open-meta");
    await wait(
      "session.turn",
      (e) => e.sessionId === testCase.sessionId && e.turnId === "acp:prompt-inspect-open-meta" && e.state === "completed",
    );
    const item = events.find(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === testCase.sessionId &&
        e.item.type === "assistant_message",
    );
    assert.ok(item?.type === "timeline.item" && item.item.type === "assistant_message");
    const actual = JSON.parse(item.item.text) as {
      method: string;
      sessionId: string | null;
      meta: { antigravity?: unknown } | null;
    };
    assert.deepEqual(
      {
        method: actual.method,
        sessionId: actual.sessionId,
        antigravity: actual.meta?.antigravity ?? null,
      },
      testCase.expected,
    );
  }
});

test("sanitizeAntigravityLaunch keeps intact bridge intact and unwraps missing bridge fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-forms-guard-"));
  try {
    const existingBridge = join(dir, "agy-bridge.mjs");
    await writeFile(existingBridge, "// intact bridge\n", "utf8");
    const intact = {
      command: "C:/node/node.exe",
      args: [existingBridge, "C:/data", "C:/agy/agy.exe", "acp", "--disable-telemetry"],
      env: { FOO: "1" },
    };
    assert.deepEqual(await sanitizeAntigravityLaunch(intact), intact);

    const missingBridge = join(dir, "missing", "agy-bridge.mjs");
    const unwrapped = await sanitizeAntigravityLaunch({
      command: "C:/node/node.exe",
      args: [missingBridge, "C:/data", "C:/agy/agy.exe", "acp", "--disable-telemetry"],
      env: { FOO: "1" },
    });
    assert.deepEqual(unwrapped, {
      command: "C:/agy/agy.exe",
      args: ["acp", "--disable-telemetry"],
      env: { FOO: "1" },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function runCleanProvider() {
  const cleaned: string[] = [];
  const runClean: ExecCommandLike = async (_command, args) => {
    assert.deepEqual(args.slice(0, 3), ["conversations", "clean", "--yes"]);
    cleaned.push(args[3]!);
    return { stdout: "", stderr: "" };
  };
  const provider = createAntigravityFormsProvider({ runClean });
  return { provider, cleaned };
}

test("catalog creates an ephemeral native session and cleans it up on close", async (t) => {
  const { provider, cleaned } = runCleanProvider();
  const { connection, wait } = await setup(t, provider);
  await connection.send({ type: "catalog", requestId: "catalog-1", cwd: workdir });
  await wait("catalog", (e) => e.requestId === "catalog-1");
  await connection.close();
  assert.equal(cleaned.length, 1);
  assert.match(cleaned[0]!, /^native-session/);
});

test("non-persistent session.open cleans up the ephemeral native session on close", async (t) => {
  const { provider, cleaned } = runCleanProvider();
  const { connection, wait } = await setup(t, provider);
  await connection.send({
    type: "session.open",
    sessionId: "ephemeral",
    requestId: "open-ephemeral",
    history: "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: false },
  });
  await wait("session.ready", (e) => e.sessionId === "ephemeral");
  await connection.close();
  assert.equal(cleaned.length, 1);
  assert.match(cleaned[0]!, /^native-session/);
});

test("persistent session.open does not clean up the native session", async (t) => {
  const { provider, cleaned } = runCleanProvider();
  const { connection, wait } = await setup(t, provider);
  await connection.send({
    type: "session.open",
    sessionId: "persistent",
    requestId: "open-persistent",
    history: "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  await wait("session.ready", (e) => e.sessionId === "persistent");
  await connection.close();
  assert.deepEqual(cleaned, []);
});

test("resuming a session with session.load does not clean up the native session", async (t) => {
  const { provider, cleaned } = runCleanProvider();
  const { connection, wait } = await setup(t, provider);
  await connection.send({
    type: "session.open",
    sessionId: "resumed",
    requestId: "open-resumed",
    history: "skip",
    persistence: { version: 1, data: { sessionId: "native-session" } },
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  await wait("session.ready", (e) => e.sessionId === "resumed");
  await connection.close();
  assert.deepEqual(cleaned, []);
});

test("session.archive and session.unarchive complete without touching the ACP child", async (t) => {
  const { provider, cleaned } = runCleanProvider();
  const { connection, events, wait } = await setup(t, provider);
  await connection.send({
    type: "session.open",
    sessionId: "archive-test",
    requestId: "open-archive",
    history: "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  await wait("session.ready", (e) => e.sessionId === "archive-test");

  await connection.send({
    type: "session.archive",
    requestId: "archive-req",
    persistence: { version: 1, data: { sessionId: "some-native-session" } },
  });
  await wait("request.completed", (e) => e.requestId === "archive-req");
  assert.ok(events.find((e) => e.type === "request.completed" && e.requestId === "archive-req"));

  await connection.send({
    type: "session.unarchive",
    requestId: "unarchive-req",
    persistence: { version: 1, data: { sessionId: "some-native-session" } },
  });
  await wait("request.completed", (e) => e.requestId === "unarchive-req");

  await connection.close();
  // No ephemeral cleanup happened because the session was persistent.
  assert.deepEqual(cleaned, []);
});

test("session.archive of an ephemeral id triggers cleanup before completing", async (t) => {
  const { provider, cleaned } = runCleanProvider();
  const { connection, wait } = await setup(t, provider);
  await connection.send({
    type: "session.open",
    sessionId: "archive-ephemeral",
    requestId: "open-archive-ephemeral",
    history: "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: false },
  });
  const opened = await wait("session.opened", (e) => e.sessionId === "archive-ephemeral");
  assert.ok(opened.persistence && typeof opened.persistence === "object" && "data" in opened.persistence &&
    typeof opened.persistence.data === "object" && opened.persistence.data !== null && !Array.isArray(opened.persistence.data) &&
    "sessionId" in opened.persistence.data && typeof opened.persistence.data.sessionId === "string");
  const nativeSessionId = (opened.persistence.data as Record<string, unknown>).sessionId as string;

  await connection.send({
    type: "session.archive",
    requestId: "archive-ephemeral-req",
    persistence: { version: 1, data: { sessionId: nativeSessionId } },
  });
  await wait("request.completed", (e) => e.requestId === "archive-ephemeral-req");
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0], nativeSessionId);

  await connection.close();
});

test("session.unarchive of an ephemeral id never triggers cleanup; only a later session.archive does", async (t) => {
  const { provider, cleaned } = runCleanProvider();
  const { connection, wait } = await setup(t, provider);
  await connection.send({
    type: "session.open",
    sessionId: "unarchive-ephemeral",
    requestId: "open-unarchive-ephemeral",
    history: "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: false },
  });
  const opened = await wait("session.opened", (e) => e.sessionId === "unarchive-ephemeral");
  assert.ok(opened.persistence && typeof opened.persistence === "object" && "data" in opened.persistence &&
    typeof opened.persistence.data === "object" && opened.persistence.data !== null && !Array.isArray(opened.persistence.data) &&
    "sessionId" in opened.persistence.data && typeof opened.persistence.data.sessionId === "string");
  const nativeSessionId = (opened.persistence.data as Record<string, unknown>).sessionId as string;

  // Un-archiving a non-persistent session must complete without ever running `agy conversations clean`,
  // even though the native id is a known ephemeral id.
  await connection.send({
    type: "session.unarchive",
    requestId: "unarchive-ephemeral-req",
    persistence: { version: 1, data: { sessionId: nativeSessionId } },
  });
  await wait("request.completed", (e) => e.requestId === "unarchive-ephemeral-req");
  assert.deepEqual(cleaned, []);

  // An explicit archive of the same ephemeral session is what triggers cleanup, exactly once.
  await connection.send({
    type: "session.archive",
    requestId: "archive-after-unarchive-req",
    persistence: { version: 1, data: { sessionId: nativeSessionId } },
  });
  await wait("request.completed", (e) => e.requestId === "archive-after-unarchive-req");
  assert.deepEqual(cleaned, [nativeSessionId]);

  // Closing the connection must not re-run cleanup for the already cleaned id.
  await connection.close();
  assert.deepEqual(cleaned, [nativeSessionId]);
});

test("session.archive of a persistent session's native id never triggers cleanup", async (t) => {
  const { provider, cleaned } = runCleanProvider();
  const { connection, wait } = await setup(t, provider);
  await connection.send({
    type: "session.open",
    sessionId: "archive-persistent",
    requestId: "open-archive-persistent",
    history: "skip",
    config: { cwd: workdir, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  const opened = await wait("session.opened", (e) => e.sessionId === "archive-persistent");
  assert.ok(opened.persistence && typeof opened.persistence === "object" && "data" in opened.persistence &&
    typeof opened.persistence.data === "object" && opened.persistence.data !== null && !Array.isArray(opened.persistence.data) &&
    "sessionId" in opened.persistence.data && typeof opened.persistence.data.sessionId === "string");
  const nativeSessionId = (opened.persistence.data as Record<string, unknown>).sessionId as string;

  await connection.send({
    type: "session.archive",
    requestId: "archive-persistent-req",
    persistence: { version: 1, data: { sessionId: nativeSessionId } },
  });
  await wait("request.completed", (e) => e.requestId === "archive-persistent-req");
  await connection.close();
  assert.deepEqual(cleaned, []);
});
