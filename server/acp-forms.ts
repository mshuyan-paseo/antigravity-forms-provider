import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { runAcpProvider, type AcpStream, type AcpStreamMessage, type RunAcpProviderOptions } from "@getpaseo/plugin/server/acp";
import { ProviderEventSchema, type ProviderEvent, type ProviderConnectRequest, type ProviderInput, type ProviderPersistence,
  type ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { answerElicitationForm, parseElicitationForm, type ParsedElicitationForm } from "./forms.ts";
import { connectStdio } from "./stdio.ts";
import { createEphemeralCleanup, type EphemeralCleanup, type ExecCommandLike } from "./ephemeral-cleanup.ts";

const prefix = "antigravity-form:";
const EPHEMERAL_NATIVE_IDS_LIMIT = 1000;
type RpcId = string | number;
type Emit = (event: ProviderEvent) => void;
type LaunchScope = { sessionId?: string; cwd?: string; env: Readonly<Record<string, string>>; ephemeral?: boolean };
type Pending = { rpcId: RpcId; form: ParsedElicitationForm; replying: boolean };

class BoundedSet {
  private readonly set = new Set<string>();
  private readonly order: string[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  add(value: string): this {
    if (this.set.has(value)) return this;
    this.set.add(value);
    this.order.push(value);
    while (this.order.length > this.limit) {
      const oldest = this.order.shift()!;
      this.set.delete(oldest);
    }
    return this;
  }

  has(value: string): boolean {
    return this.set.has(value);
  }
}
const toRecord = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

/** Read the native Antigravity session id encoded in a Paseo persistence blob. */
function readNativeSessionId(persistence: ProviderPersistence | undefined): string | undefined {
  if (!persistence || typeof persistence.data !== "object" || persistence.data === null || Array.isArray(persistence.data)) {
    return undefined;
  }
  const data = persistence.data as Record<string, unknown>;
  return typeof data.sessionId === "string" ? data.sessionId : undefined;
}

function connectWithForms(
  options: Extract<RunAcpProviderOptions, { command: readonly [string, ...string[]] }>,
  request: ProviderConnectRequest,
  runClean?: ExecCommandLike,
) {
  const launch = request.launch ?? {
    command: options.command?.[0] ?? "agy",
    args: options.command?.slice(1) ?? ["acp", "--disable-telemetry"],
    env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  };
  const scopes = new AsyncLocalStorage<LaunchScope>();
  const sessions = new Map<string, ReturnType<typeof wrapTransport>>();
  const transports = new Set<ReturnType<typeof wrapTransport>>();
  const ephemeralNativeIds = new BoundedSet(EPHEMERAL_NATIVE_IDS_LIMIT);
  const listeners = new Set<Emit>();
  const emit: Emit = (event) => {
    const parsed = ProviderEventSchema.parse(event);
    for (const listener of listeners) listener(parsed);
  };
  const { command: _command, ...rest } = options;
  const forms = request.capabilities.includes("permission");
  const ephemeralCleanup = createEphemeralCleanup({ launch, ...(runClean && { runClean }) });
  const adapter = runAcpProvider({
    ...rest,
    connector() {
      const scope = scopes.getStore();
      const transport = connectStdio(launch, scope?.cwd, scope?.env ?? {});
      const adapted = wrapTransport(transport, forms ? scope?.sessionId : undefined, scope?.ephemeral ?? false, ephemeralNativeIds, ephemeralCleanup, emit, () => {
        transports.delete(adapted);
        if (scope?.sessionId && sessions.get(scope.sessionId) === adapted) sessions.delete(scope.sessionId);
      });
      transports.add(adapted);
      if (scope?.sessionId) sessions.set(scope.sessionId, adapted);
      return adapted.stream;
    },
  });
  return adapter.connect(request).then((base) => {
    const off = base.onEvent(emit);
    let closing: Promise<void> | undefined;
    return {
      version: base.version,
      capabilities: [...new Set([...base.capabilities, "session.archive", "session.unarchive"])],
      async send(input: ProviderInput) {
        if (closing) throw Error("Antigravity ACP connection is closed");
        if (input.type === "session.permission" && input.permissionId.startsWith(prefix)) {
          const transport = sessions.get(input.sessionId);
          if (!transport) throw Error("This Antigravity form is no longer waiting for an answer");
          await transport.respond(input);
          return;
        }
        if (input.type === "session.archive") {
          // Only non-persistent (catalog / persist:false) native sessions are cleaned on archive.
          const nativeSessionId = readNativeSessionId(input.persistence);
          if (nativeSessionId && ephemeralNativeIds.has(nativeSessionId)) {
            await ephemeralCleanup.schedule(nativeSessionId);
          }
          emit({ type: "request.completed", requestId: input.requestId });
          return;
        }
        if (input.type === "session.unarchive") {
          // Un-archiving resumes a session; it must never delete native data.
          emit({ type: "request.completed", requestId: input.requestId });
          return;
        }
        if (input.type === "session.open") {
          // The SDK starts its per-session connector from inside send's asynchronous work.
          // Carry launch information through that call chain, never through a shared current session.
          const isResuming = !!input.persistence;
          const ephemeral = input.config.persist === false && !isResuming;
          return scopes.run({ sessionId: input.sessionId, cwd: input.config.cwd, env: input.config.env, ephemeral }, () => base.send(input));
        }
        if (input.type === "catalog") {
          return scopes.run({ cwd: input.cwd, env: {}, ephemeral: true }, () => base.send(input));
        }
        return base.send(input);
      },
      onEvent(listener: Emit) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      close() {
        if (!closing) closing = (async () => {
          // The SDK waits on in-flight prompts before closing. Stop transports first so an
          // unanswered RPC (or an unresponsive child) cannot hold provider shutdown open.
          await Promise.allSettled([...transports].map((transport) => transport.stop()));
          await base.close();
          off();
          listeners.clear();
          scopes.disable();
          await ephemeralCleanup.dispose();
        })();
        return closing;
      },
    };
  });
}

function wrapTransport(
  source: AcpStream & { stop(): Promise<void> },
  sessionId: string | undefined,
  ephemeral: boolean,
  ephemeralNativeIds: BoundedSet,
  ephemeralCleanup: EphemeralCleanup,
  emit: Emit,
  onClosed: () => void,
) {
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  const pending = new Map<string, Pending>();
  const askQuestionCalls = new Set<string>();
  let prompt: { id: RpcId; nativeSessionId: string } | undefined;
  let stopped = false;
  let newSessionRpcId: RpcId | undefined;
  let capturedNativeSessionId: string | undefined;
  // The phone and desktop share the daemon. Invalidate exactly once before delivering a second click.
  const resolve = (id: string) => {
    if (pending.delete(id) && sessionId) emit({ type: "session.permission_resolved", sessionId, permissionId: id });
  };
  const wireResult = (id: RpcId, result: unknown) => writer.write({ jsonrpc: "2.0", id, result });
  const finish = () => {
    if (stopped) return;
    stopped = true;
    prompt = undefined;
    askQuestionCalls.clear();
    for (const id of pending.keys()) resolve(id);
    if (capturedNativeSessionId) {
      void ephemeralCleanup.schedule(capturedNativeSessionId).catch(() => {});
    }
    onClosed();
  };
  const cancelForms = () => {
    prompt = undefined;
    askQuestionCalls.clear();
    for (const [id, form] of pending) {
      if (!form.replying) void wireResult(form.rpcId, { action: "cancel" }).catch(() => {});
      resolve(id);
    }
  };
  const stream: AcpStream = {
    readable: new ReadableStream({
      async pull(controller) {
        try {
          while (true) {
            const { done, value: frame } = await reader.read();
            if (done) { finish(); controller.close(); return; }
            if ("method" in frame && frame.method === "session/update" && prompt) {
              const args = toRecord(frame.params);
              const update = toRecord(args.update);
              if (args.sessionId === prompt.nativeSessionId && typeof update.toolCallId === "string") {
                if (update.sessionUpdate === "tool_call" && update.name === "ask_question" &&
                    update.status === "in_progress" && askQuestionCalls.size < 32) askQuestionCalls.add(update.toolCallId);
                if (update.status === "completed" || update.status === "failed") askQuestionCalls.delete(update.toolCallId);
              }
            }
            if ("method" in frame && frame.method === "$/cancel_request" && !("id" in frame)) {
              const requestId = toRecord(frame.params).requestId;
              const match = [...pending].find(([, item]) => item.rpcId === requestId);
              if (match) { resolve(match[0]); continue; }
            }
            if ("method" in frame && frame.method === "elicitation/create" &&
                "id" in frame && (typeof frame.id === "string" || typeof frame.id === "number")) {
              const args = toRecord(frame.params);
              // A matching real prompt and native ACP session are required. No URL or out-of-session UI.
              if (!sessionId || !prompt || args.sessionId !== prompt.nativeSessionId) {
                await wireResult(frame.id, { action: "decline" });
                continue;
              }
              if ([...pending.values()].some((item) => item.rpcId === frame.id)) continue;
              const permissionId = prefix + randomUUID();
              const form = pending.size < 8 ? parseElicitationForm(permissionId, args, {
                antigravityAskQuestion: typeof args.toolCallId === "string" && askQuestionCalls.has(args.toolCallId),
              }) : null;
              if (!form) {
                await wireResult(frame.id, { action: "decline" });
                continue;
              }
              pending.set(permissionId, { form, rpcId: frame.id, replying: false });
              emit({ type: "session.permission", sessionId, request: form.permission });
              continue;
            }
            if (prompt && !("method" in frame) && frame.id === prompt.id) cancelForms();
            if (newSessionRpcId !== undefined && !("method" in frame) && frame.id === newSessionRpcId && "result" in frame) {
              const result = toRecord(frame.result);
              if (typeof result.sessionId === "string") {
                capturedNativeSessionId = result.sessionId;
                ephemeralNativeIds.add(capturedNativeSessionId);
              }
            }
            controller.enqueue(frame);
            return;
          }
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      cancel(reason) {
        finish();
        return reader.cancel(reason);
      },
    }),
    writable: new WritableStream({
      write(frame) {
        if ("method" in frame) {
          const args = toRecord(frame.params);
          if (sessionId && frame.method === "initialize") {
            const capabilities = toRecord(args.clientCapabilities);
            frame = { ...frame, params: { ...args, clientCapabilities: {
              ...capabilities, elicitation: { ...toRecord(capabilities.elicitation), form: {} },
            } } };
          }
          if (frame.method === "session/prompt" && "id" in frame &&
              (typeof frame.id === "string" || typeof frame.id === "number") && typeof args.sessionId === "string") {
            prompt = { id: frame.id, nativeSessionId: args.sessionId };
          }
          if (ephemeral && frame.method === "session/new" && "id" in frame &&
              (typeof frame.id === "string" || typeof frame.id === "number")) {
            newSessionRpcId = frame.id;
          }
          if (frame.method === "session/cancel" || frame.method === "session/close") cancelForms();
        }
        return writer.write(frame);
      },
      close() { finish(); return writer.close(); },
      abort(reason) { finish(); return writer.abort(reason); },
    }),
  };
  return {
    stream,
    async respond(input: Extract<ProviderInput, { type: "session.permission" }>) {
      const item = pending.get(input.permissionId);
      if (stopped || !item || item.replying) throw Error("This Antigravity form is no longer waiting for an answer");
      const answer = answerElicitationForm(item.form, input.response);
      item.replying = true;
      try {
        await wireResult(item.rpcId, answer);
      } finally {
        resolve(input.permissionId);
      }
    },
    async stop() {
      cancelForms();
      await source.stop();
    },
  };
}

/** Decorate only the ACP connection, retaining the original provider registration. */
export function runAcpProviderWithForms(options: RunAcpProviderOptions, runClean?: ExecCommandLike): ProviderRegistration {
  if (!options.command) throw Error("Antigravity form bridge needs a command-backed ACP provider");
  return {
    ...runAcpProvider(options),
    connect: (request) => connectWithForms(options, request, runClean),
  };
}
