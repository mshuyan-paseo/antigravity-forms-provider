import { createInterface } from "node:readline";

const nativeId = "native-session";
const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
let activeSessionId = nativeId;
let newSessionCount = 0;
let lastOpen = null;
let turn;
let question;
let scenario;
let elicitation = false;
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const update = (sessionUpdate, fields) =>
  send({ method: "session/update", params: { sessionId: activeSessionId, update: { sessionUpdate, ...fields } } });
const finish = (stopReason, content) => {
  if (content) update("agent_message_chunk", { content: { type: "text", text: JSON.stringify(content) } });
  if (turn !== undefined) send({ id: turn, result: { stopReason } });
  turn = undefined;
};
const ask = () => send({ id: question, method: "elicitation/create", params: {
  sessionId: activeSessionId, mode: "form", message: "Choose direction",
  requestedSchema: { type: "object", properties: {
    direction: { type: "string", title: "Direction", oneOf: [{ const: "keep", title: "Keep" }, { const: "change", title: "Change" }] },
    reason: { type: "string", title: "Reason" },
  }, required: ["direction", "reason"] },
} });
const askOfficial = () => {
  const toolCallId = "call_official_form";
  const title1 = "Which design should we choose?";
  const title2 = "Would you like to add a reason?";
  const rawInput = { questions: [{ question: title1 }, { question: title2 }] };
  const choices = (title) => ({
    type: "string", title, oneOf: [{ const: "1", title: "Mint" }, { const: "2", title: "Vanilla" }],
  });
  const other = (title) => ({ type: "string", title: "Other", description: "Optional free-form answer to: " + title });
  update("tool_call", { toolCallId, name: "ask_question", title: "Run ask_question", kind: "other", status: "in_progress", rawInput });
  send({ id: question, method: "elicitation/create", params: {
    sessionId: activeSessionId, toolCallId, mode: "form", message: "The agent has 2 questions.",
    requestedSchema: { type: "object", properties: { q1: choices(title1), q1_other: other(title1), q2: choices(title2), q2_other: other(title2) } },
  } });
};
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  switch (method) {
    case "initialize":
      // Test-only: lets a launch fail the ACP handshake without changing command/args/SSH env,
      // so status-cache tests can exercise connect-failure invalidation on the same cache key.
      if (process.env.AGY_TEST_FAIL_CONNECT) process.exit(1);
      elicitation = !!params.clientCapabilities?.elicitation?.form;
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        },
      });
      break;
    case "session/new":
      activeSessionId = `${nativeId}-${++newSessionCount}`;
      lastOpen = { method, sessionId: null, meta: params?._meta ?? null };
      send({ id, result: { sessionId: activeSessionId, modes } });
      update("available_commands_update", { availableCommands: [] });
      break;
    case "session/load":
      activeSessionId = params?.sessionId ?? nativeId;
      lastOpen = { method, sessionId: params?.sessionId ?? null, meta: params?._meta ?? null };
      send({ id, result: { modes } });
      update("available_commands_update", { availableCommands: [] });
      break;
    case "session/set_mode":
      send({ id, result: {} });
      break;
    case "session/prompt":
      if (turn !== undefined) throw new Error("A second prompt was sent instead of replying to the original form");
      turn = id;
      scenario = params.prompt[0]?.text;
      question = 13;
      if (!elicitation) finish("end_turn", { fallback: true });
      else if (scenario === "inspect-open-meta") finish("end_turn", lastOpen);
      else if (scenario === "official") askOfficial();
      else if (scenario === "withdraw") {
        ask();
        setTimeout(() => {
          send({ method: "$/cancel_request", params: { requestId: question } });
          finish("end_turn", { withdrawn: true });
        }, 100);
      }
      else if (scenario === "exit") { ask(); setTimeout(() => process.exit(3), 400); }
      else if (scenario === "terminal") { ask(); setTimeout(() => finish("end_turn", { stopped: true }), 400); }
      else if (scenario === "unsupported") send({ id: question, method: "elicitation/create", params: {
        sessionId: activeSessionId, mode: "url", message: "Open URL", url: "https://example.invalid",
      } });
      else ask();
      break;
    case "session/cancel":
      finish("cancelled", { canceled: true });
      break;
    case "session/close":
      send({ id, result: {} });
      break;
    default:
      if (id === question && turn !== undefined) {
        if (result?.action === "cancel" || scenario === "terminal") break;
        if (scenario === "official") update("tool_call_update", { toolCallId: "call_official_form", status: "completed" });
        if (scenario === "chained" && question === 13 && result?.action === "accept") {
          question = "follow-up";
          ask();
        } else finish("end_turn", { nativeRequestId: id, ...result, env: process.env.PASEO_FORM_TEST, cwd: process.cwd() });
      }
  }
}
