import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ProviderLaunch, ProviderRegistration, ProviderStatus } from "@getpaseo/plugin/server/provider";
import {
  createStatusCache,
  DEFAULT_FRESH_TTL_MS,
  DEFAULT_NEGATIVE_TTL_MS,
  DEFAULT_STALE_TTL_MS,
} from "../server/status-cache.ts";
import { createAntigravityFormsProvider } from "../server/provider.ts";

const fixture = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));

// A virtual clock so every expiry is exercised deterministically, with no real sleeping.
function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

function launch(over: Partial<ProviderLaunch> = {}): ProviderLaunch {
  return { command: "agy", args: ["acp", "--disable-telemetry"], env: {}, ...over };
}

const ok = (diagnostic = "ok"): ProviderStatus => ({ available: true, diagnostic });
const bad = (diagnostic = "bad"): ProviderStatus => ({ available: false, diagnostic });

type ProbeBehavior = (launch: ProviderLaunch | undefined, callIndex: number) => Promise<ProviderStatus>;

// A probe that records every call and lets each test script the per-call result.
function fakeProbe(initial?: ProbeBehavior) {
  const calls: Array<ProviderLaunch | undefined> = [];
  let behavior: ProbeBehavior = initial ?? (async () => ok());
  const probe = (launch: ProviderLaunch | undefined): Promise<ProviderStatus> => {
    const index = calls.length;
    calls.push(launch);
    return behavior(launch, index);
  };
  return { probe, calls, set: (fn: ProbeBehavior) => { behavior = fn; } };
}

// Let a fire-and-forget background refresh settle without a wall-clock sleep.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

// ProviderRegistration.status is optional; this provider always defines it. Narrow once per test.
function statusOf(provider: ProviderRegistration): NonNullable<ProviderRegistration["status"]> {
  const status = provider.status;
  assert.ok(status);
  return status;
}

test("default TTLs match the agreed policy", () => {
  assert.equal(DEFAULT_FRESH_TTL_MS, 60_000);
  assert.equal(DEFAULT_STALE_TTL_MS, 600_000);
  assert.equal(DEFAULT_NEGATIVE_TTL_MS, 5_000);
});

test("fresh positive cache serves repeated status() with a single probe", async () => {
  const c = clock();
  const p = fakeProbe();
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  const l = launch();
  const first = await cache.status(l);
  c.advance(DEFAULT_FRESH_TTL_MS - 1);
  const second = await cache.status(l);
  assert.equal(p.calls.length, 1);
  assert.deepEqual(first, ok());
  assert.equal(second, first);
});

test("concurrent status() calls share one in-flight probe", async () => {
  const c = clock();
  let calls = 0;
  let resolveProbe!: (status: ProviderStatus) => void;
  const gate = new Promise<ProviderStatus>((resolve) => { resolveProbe = resolve; });
  const cache = createStatusCache({ probe: async () => { calls++; return gate; }, now: c.now });
  const l = launch();
  const a = cache.status(l);
  const b = cache.status(l);
  const d = cache.status(l);
  assert.equal(calls, 1);
  resolveProbe(ok());
  const results = await Promise.all([a, b, d]);
  assert.equal(calls, 1);
  for (const result of results) assert.deepEqual(result, ok());
});

test("command, args and SSH env form independent keys; other env does not", async () => {
  const c = clock();
  const p = fakeProbe();
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  const base = launch();
  const variants = [
    base,
    launch({ command: "other-agy" }),
    launch({ args: ["acp"] }),
    launch({ env: { SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 2" } }),
    launch({ env: { SSH_CLIENT: "1.2.3.4 1 2" } }),
    launch({ env: { SSH_TTY: "/dev/pts/0" } }),
    launch({ env: { UNRELATED: "x" } }),
  ];
  for (const l of variants) await cache.status(l);
  assert.equal(p.calls.length, 6);
  await cache.status(base);
  await cache.status(launch({ env: { UNRELATED: "y" } }));
  assert.equal(p.calls.length, 6);
});

test("stale window returns the cached result before the background refresh completes", async () => {
  const c = clock();
  let calls = 0;
  let resolveRefresh!: (status: ProviderStatus) => void;
  const refreshGate = new Promise<ProviderStatus>((resolve) => { resolveRefresh = resolve; });
  const cache = createStatusCache({
    probe: async () => { calls++; return calls === 1 ? ok("first") : refreshGate; },
    now: c.now,
  });
  const l = launch();
  const first = await cache.status(l);
  c.advance(DEFAULT_FRESH_TTL_MS + 1);
  const stale = await cache.status(l);
  assert.equal(stale, first);
  assert.equal(stale.diagnostic, "first");
  assert.equal(calls, 2);
  resolveRefresh(ok("second"));
  await settle();
  const refreshed = await cache.status(l);
  assert.equal(refreshed.diagnostic, "second");
  assert.equal(calls, 2);
});

test("past the reusable window status() re-probes synchronously", async () => {
  const c = clock();
  const p = fakeProbe(async (_l, i) => ok(i === 0 ? "first" : "second"));
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  const l = launch();
  await cache.status(l);
  c.advance(DEFAULT_STALE_TTL_MS + 1);
  const result = await cache.status(l);
  assert.equal(result.diagnostic, "second");
  assert.equal(p.calls.length, 2);
});

test("negative results expire after negativeTtlMs and re-probe to recover", async () => {
  const c = clock();
  const p = fakeProbe(async (_l, i) => (i === 0 ? bad("missing") : ok("fixed")));
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  const l = launch();
  const first = await cache.status(l);
  assert.deepEqual(first, bad("missing"));
  c.advance(DEFAULT_NEGATIVE_TTL_MS - 1);
  const cached = await cache.status(l);
  assert.equal(cached, first);
  assert.equal(p.calls.length, 1);
  c.advance(1);
  const recovered = await cache.status(l);
  assert.deepEqual(recovered, ok("fixed"));
  assert.equal(p.calls.length, 2);
});

test("undefined launch passes through and never touches the cache", async () => {
  const c = clock();
  const p = fakeProbe(async (l) => (l ? ok("configured") : bad("Install Antigravity 1.5.0 or later.")));
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  await cache.status(launch());
  const a = await cache.status(undefined);
  const b = await cache.status(undefined);
  assert.deepEqual(a, bad("Install Antigravity 1.5.0 or later."));
  assert.deepEqual(b, a);
  assert.equal(p.calls.length, 3);
  assert.equal(p.calls[1], undefined);
  assert.equal(p.calls[2], undefined);
});

test("prewarm seeds a fresh positive that status() serves without probing", async () => {
  const c = clock();
  const p = fakeProbe();
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  const l = launch();
  cache.prewarm(l);
  const result = await cache.status(l);
  assert.equal(result.available, true);
  assert.equal(result.diagnostic, "SSH session: no\nSign-in: can differ from agy over SSH");
  assert.equal(p.calls.length, 0);
});

test("prewarm diagnostic reports the SSH variable like upstream describeSignIn", async () => {
  const c = clock();
  const p = fakeProbe();
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  cache.prewarm(launch({ env: { SSH_CLIENT: "1.2.3.4 1 2" } }));
  const result = await cache.status(launch({ env: { SSH_CLIENT: "1.2.3.4 1 2" } }));
  assert.equal(result.diagnostic, "SSH session: yes (SSH_CLIENT)\nSign-in: can differ from agy outside SSH");
  assert.equal(p.calls.length, 0);
});

test("invalidate clears the positive so the next status() re-probes", async () => {
  const c = clock();
  const p = fakeProbe(async () => bad("now missing"));
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  const l = launch();
  cache.prewarm(l);
  cache.invalidate(l);
  const result = await cache.status(l);
  assert.deepEqual(result, bad("now missing"));
  assert.equal(p.calls.length, 1);
});

test("invalidate is a no-op for undefined and only clears the matching key", async () => {
  const c = clock();
  const p = fakeProbe();
  const cache = createStatusCache({ probe: p.probe, now: c.now });
  const a = launch();
  const b = launch({ command: "other" });
  cache.prewarm(a);
  cache.prewarm(b);
  cache.invalidate(undefined);
  cache.invalidate(b);
  const ra = await cache.status(a);
  assert.equal(ra.available, true);
  assert.equal(p.calls.length, 0);
  await cache.status(b);
  assert.equal(p.calls.length, 1);
});

test("a background refresh that returns unavailable overwrites the cache with the negative", async () => {
  const c = clock();
  let calls = 0;
  const cache = createStatusCache({
    probe: async () => { calls++; return calls === 1 ? ok("first") : bad("sign-in lost"); },
    now: c.now,
  });
  const l = launch();
  await cache.status(l);
  c.advance(DEFAULT_FRESH_TTL_MS + 1);
  const stale = await cache.status(l);
  assert.equal(stale.available, true);
  await settle();
  const after = await cache.status(l);
  assert.deepEqual(after, bad("sign-in lost"));
  assert.equal(calls, 2);
});

test("a background refresh that throws invalidates the cache without an unhandled rejection", async () => {
  const c = clock();
  let calls = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const cache = createStatusCache({
      probe: async () => {
        calls++;
        if (calls === 1) return ok("first");
        if (calls === 2) throw new Error("probe exploded");
        return ok("recovered");
      },
      now: c.now,
    });
    const l = launch();
    await cache.status(l);
    c.advance(DEFAULT_FRESH_TTL_MS + 1);
    const stale = await cache.status(l);
    assert.equal(stale.available, true);
    await settle();
    assert.deepEqual(unhandled, []);
    const recovered = await cache.status(l);
    assert.deepEqual(recovered, ok("recovered"));
    assert.equal(calls, 3);
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
  }
});

test("injected TTLs and clock drive expiry deterministically", async () => {
  const c = clock();
  const p = fakeProbe();
  const cache = createStatusCache({
    probe: p.probe, now: c.now, freshTtlMs: 10, staleTtlMs: 100, negativeTtlMs: 5,
  });
  const l = launch();
  await cache.status(l);
  c.advance(9);
  await cache.status(l);
  assert.equal(p.calls.length, 1);
  c.advance(1);
  await cache.status(l);
  await settle();
  assert.equal(p.calls.length, 2);
  c.advance(100);
  await cache.status(l);
  assert.equal(p.calls.length, 3);
});

test("invalidate during a slow probe discards the stale result and forces a fresh probe", async () => {
  const c = clock();
  let calls = 0;
  let resolveOld!: (status: ProviderStatus) => void;
  const oldGate = new Promise<ProviderStatus>((resolve) => { resolveOld = resolve; });
  const cache = createStatusCache({
    probe: async () => { calls++; return calls === 1 ? oldGate : ok("fresh"); },
    now: c.now,
  });
  const l = launch();
  const first = cache.status(l);
  assert.equal(calls, 1);
  cache.invalidate(l);
  // invalidate must drop the in-flight slot so this starts a NEW probe instead of riding the old one.
  const second = cache.status(l);
  assert.equal(calls, 2);
  const secondResult = await second;
  assert.deepEqual(secondResult, ok("fresh"));
  // The old probe now returns a positive late; it must not rewrite the invalidated cache.
  resolveOld(ok("stale-positive"));
  const firstResult = await first;
  assert.deepEqual(firstResult, ok("stale-positive"));
  await settle();
  const after = await cache.status(l);
  assert.deepEqual(after, ok("fresh"));
  assert.equal(calls, 2);
});

test("prewarm during a slow probe is not clobbered by the stale negative or thrown result", async () => {
  for (const outcome of ["negative", "throw"] as const) {
    const c = clock();
    let calls = 0;
    let resolveOld!: (status: ProviderStatus) => void;
    let rejectOld!: (error: Error) => void;
    const oldGate = new Promise<ProviderStatus>((resolve, reject) => { resolveOld = resolve; rejectOld = reject; });
    const cache = createStatusCache({ probe: async () => { calls++; return oldGate; }, now: c.now });
    const l = launch();
    const first = cache.status(l);
    const firstSettled = first.catch(() => {});
    assert.equal(calls, 1);
    cache.prewarm(l);
    // The prewarm is served immediately from the cache, without riding or restarting the old probe.
    const prewarmed = await cache.status(l);
    assert.equal(prewarmed.available, true);
    assert.equal(calls, 1);
    if (outcome === "negative") resolveOld(bad("stale-negative"));
    else rejectOld(new Error("stale probe failure"));
    await firstSettled;
    await settle();
    const after = await cache.status(l);
    assert.equal(after.available, true);
    assert.equal(after.diagnostic, "SSH session: no\nSign-in: can differ from agy over SSH");
    assert.equal(calls, 1);
  }
});

// Provider-level integration: a real fake-agy child process, still on a virtual clock. Non-SSH env
// vars are excluded from the cache key, so AGY_TEST_FAIL_CONNECT toggles the outcome on the SAME key.
const connectRequest = (l: ProviderLaunch) => ({ launch: l, versions: [1], capabilities: [] as string[] });
const goodLaunch = () => launch({ command: process.execPath, args: [fixture], env: { AGY_TEST_FAIL_CONNECT: "" } });
const failLaunch = () => launch({ command: process.execPath, args: [fixture], env: { AGY_TEST_FAIL_CONNECT: "1" } });

test("connect success prewarms so status() is a cache hit even for a launch that would fail", async () => {
  const c = clock();
  const provider = createAntigravityFormsProvider({ now: c.now });
  const statusFn = statusOf(provider);
  const connection = await provider.connect(connectRequest(goodLaunch()));
  await connection.close();
  const status = await statusFn({ launch: failLaunch() });
  assert.equal(status.available, true);
  assert.equal(status.diagnostic, "SSH session: no\nSign-in: can differ from agy over SSH");
});

test("connect failure invalidates the prewarmed positive for the same cache key", async () => {
  const c = clock();
  const provider = createAntigravityFormsProvider({ now: c.now });
  const statusFn = statusOf(provider);
  const connection = await provider.connect(connectRequest(goodLaunch()));
  await connection.close();
  assert.equal((await statusFn({ launch: failLaunch() })).available, true);
  await assert.rejects(provider.connect(connectRequest(failLaunch())));
  const status = await statusFn({ launch: failLaunch() });
  assert.equal(status.available, false);
});

test("prewarm diagnostic is identical to a real upstream probe's diagnostic", async () => {
  const c = clock();
  const provider = createAntigravityFormsProvider({ now: c.now });
  const statusFn = statusOf(provider);
  const l = launch({ command: process.execPath, args: [fixture], env: {} });
  const connection = await provider.connect(connectRequest(l));
  await connection.close();
  const prewarmed = await statusFn({ launch: l });
  assert.equal(prewarmed.available, true);
  c.advance(DEFAULT_STALE_TTL_MS + 1);
  const probed = await statusFn({ launch: l });
  assert.equal(probed.available, true);
  assert.equal(prewarmed.diagnostic, probed.diagnostic);
});

test("prewarm diagnostic matches upstream for an SSH launch too", async () => {
  const c = clock();
  const provider = createAntigravityFormsProvider({ now: c.now });
  const statusFn = statusOf(provider);
  const l = launch({
    command: process.execPath, args: [fixture], env: { SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 2" },
  });
  const connection = await provider.connect(connectRequest(l));
  await connection.close();
  const prewarmed = await statusFn({ launch: l });
  c.advance(DEFAULT_STALE_TTL_MS + 1);
  const probed = await statusFn({ launch: l });
  assert.equal(prewarmed.diagnostic, probed.diagnostic);
  assert.match(prewarmed.diagnostic ?? "", /SSH session: yes \(SSH_CONNECTION\)/);
});

test("provider status with no launch reports the install hint and bypasses the cache", async () => {
  const c = clock();
  const provider = createAntigravityFormsProvider({ now: c.now });
  const statusFn = statusOf(provider);
  const connection = await provider.connect(connectRequest(goodLaunch()));
  await connection.close();
  const status = await statusFn({});
  assert.equal(status.available, false);
  assert.equal(status.diagnostic, "Install Antigravity 1.5.0 or later.");
});
