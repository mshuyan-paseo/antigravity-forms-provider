import assert from "node:assert/strict";
import test from "node:test";
import { answerElicitationForm, parseElicitationForm } from "../server/forms.ts";

function request(properties: Record<string, unknown>, required: string[] = Object.keys(properties)) {
  const result = parseElicitationForm("form-1", {
    mode: "form",
    sessionId: "session-1",
    message: "Choose how to continue",
    requestedSchema: { type: "object", properties, required },
  });
  assert.ok(result);
  return result;
}

function questions(form: ReturnType<typeof request>) {
  return form.permission.input!.questions as {
    header: string;
    question: string;
    options: { label: string; description?: string }[];
    allowOther: boolean;
    allowEmpty: boolean;
    multiSelect: boolean;
  }[];
}

function answer(form: ReturnType<typeof request>, values: string[]) {
  return answerElicitationForm(form, {
    behavior: "allow",
    updatedInput: {
      ...form.permission.input,
      answers: Object.fromEntries(values.map((value, index) => [questions(form)[index]!.header, value])),
    },
  });
}

test("renders titled choices and free text on the native card and returns ACP property names", () => {
  const form = request({
    scope: {
      type: "string",
      title: "Scope",
      description: "Which components should change?",
      oneOf: [
        { const: "backend_only", title: "Backend", description: "Keep the frontend" },
        { const: "no_changes", title: "No changes" },
      ],
    },
    note: { type: "string", title: "Notes" },
  });
  assert.equal(form.permission.id, "form-1");
  assert.equal(form.permission.kind, "question");
  assert.equal(form.permission.description, "Choose how to continue");
  assert.match(questions(form)[0]!.question, /Choose how to continue\n\nWhich components should change\?/);
  assert.deepEqual(questions(form)[0]!.options, [
    { label: "Backend", description: "Keep the frontend" },
    { label: "No changes" },
  ]);
  assert.deepEqual(questions(form)[1]!.options, []);
  assert.deepEqual(answer(form, ["Backend", "Do not deploy, even after tests"]), {
    action: "accept",
    content: { scope: "backend_only", note: "Do not deploy, even after tests" },
  });
  assert.deepEqual(answer(form, ["No changes", "Pause"]), {
    action: "accept",
    content: { scope: "no_changes", note: "Pause" },
  });
  assert.deepEqual(answerElicitationForm(form, { behavior: "deny", message: "Dismissed by user" }), {
    action: "decline",
  });
});

test("does not accept an arbitrary answer to a strict choice or incomplete form", () => {
  const form = request({ choice: { type: "string", enum: ["A", "B"], default: "A" } });
  assert.equal(questions(form)[0]!.allowOther, false);
  assert.throws(() => answer(form, ["C"]));
  assert.throws(() => answer(form, []));
  assert.throws(() => answerElicitationForm(form, {
    behavior: "allow", updatedInput: { answers: { [questions(form)[0]!.header]: "A", injected: "x" } },
  }));
  assert.throws(() => answerElicitationForm(form, { behavior: "allow" }));
});

test("optional inputs provide an explicit skip, without relying on old card empty dismissal", () => {
  const form = request({ note: { type: "string", default: "Do not copy this" } }, []);
  const [note] = questions(form);
  assert.ok(note?.allowOther);
  assert.equal(note!.allowEmpty, false);
  assert.equal(note!.options.length, 1);
  const skip = note!.options[0]!.label;
  assert.deepEqual(answer(form, [skip]), { action: "accept", content: {} });
  assert.deepEqual(answer(form, [skip.trim()]), { action: "accept", content: { note: skip.trim() } });
  assert.deepEqual(answer(form, ["My own answer"]), {
    action: "accept", content: { note: "My own answer" },
  });
  assert.deepEqual(answerElicitationForm(form, { behavior: "deny" }), { action: "decline" });
});

test("does not conflate equal question titles or colliding labels", () => {
  const form = request({
    first: { type: "string", title: "Scope", oneOf: [{ const: "v1", title: "Same" }, { const: "v2", title: "Same" }] },
    second: { type: "string", title: "Scope", enum: ["x", "y"] },
  });
  const [first, second] = questions(form);
  assert.notEqual(first!.header, second!.header);
  assert.notEqual(first!.options[0]!.label, first!.options[1]!.label);
  assert.deepEqual(answer(form, [first!.options[1]!.label, "y"]), {
    action: "accept", content: { first: "v2", second: "y" },
  });
});

test("restores typed scalar and multi-select values and validates bounds", () => {
  const form = request({
    confirm: { type: "boolean" },
    count: { type: "integer", minimum: 1, maximum: 5 },
    parts: {
      type: "array", minItems: 2, maxItems: 2,
      items: { anyOf: [{ const: "svc-a", title: "Service A" }, { const: "svc-b", title: "Service B" }] },
    },
  });
  const [confirm, , parts] = questions(form);
  const no = confirm!.options[1]!.label;
  assert.equal(parts!.multiSelect, true);
  assert.deepEqual(answer(form, [no, "3", "Service B, Service A"]), {
    action: "accept", content: { confirm: false, count: 3, parts: ["svc-b", "svc-a"] },
  });
  assert.throws(() => answer(form, [no, "0", "Service B, Service A"]));
  assert.throws(() => answer(form, [no, "1.5", "Service B, Service A"]));
  assert.throws(() => answer(form, [no, "1", "Service B"]));
  assert.throws(() => answer(form, [no, "1", "Service B, Service B"]));
});

test("does not accept malformed, URL-based, or lossy schemas", () => {
  for (const input of [
    { mode: "url", url: "https://example.invalid" },
    { mode: "form", message: "Won't guess required keys", requestedSchema: {
      properties: { a: { type: "string" } }, required: ["missing"],
    } },
    { mode: "form", message: "Won't flatten nested schemas", requestedSchema: {
      properties: { a: { type: "string" }, b: { type: "object" } },
    } },
    { mode: "form", message: "Won't guess a strict pattern", requestedSchema: {
      properties: { a: { type: "string", pattern: "expensive or invalid regular expression" } },
    } },
  ]) assert.equal(parseElicitationForm("form-2", input), null);
});

const neonAskQuestion = {
  mode: "form",
  sessionId: "session-1",
  toolCallId: "question-1",
  message: "Please answer the following questions",
  requestedSchema: {
    type: "object",
    properties: {
      q1: { type: "string", title: "Which flavour?", oneOf: [{ const: "1", title: "Mint" }, { const: "2", title: "Vanilla" }] },
      q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which flavour?" },
      q2: { type: "string", title: "Optional: Which cup?", oneOf: [{ const: "1", title: "Paper" }, { const: "2", title: "Glass" }] },
      q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Optional: Which cup?" },
    },
  },
};

test("Neon ask_question shows one choice-or-write card field per ACP question", () => {
  const form = parseElicitationForm("neon", neonAskQuestion, { antigravityAskQuestion: true });
  assert.ok(form);
  const rows = questions(form);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(({ allowOther }) => allowOther));
  assert.match(rows[0]!.question, /Which flavour\?/);
  assert.equal(rows[1]!.question, "Optional: Which cup?");
  const [mint, , noFlavour] = rows[0]!.options;
  const [, glass, noCup] = rows[1]!.options;
  assert.equal(mint!.label.trim(), "Mint");
  assert.deepEqual(answer(form, [mint!.label, "陶瓷杯"]), { action: "accept", content: { q1: "1", q2_other: "陶瓷杯" } });
  assert.deepEqual(answer(form, ["Mint", glass!.label]), { action: "accept", content: { q1_other: "Mint", q2: "2" } });
  assert.deepEqual(answer(form, [noFlavour!.label, noCup!.label]), { action: "accept", content: {} });
  assert.deepEqual(answer(form, [noFlavour!.label.trim(), noCup!.label]), {
    action: "accept", content: { q1_other: noFlavour!.label.trim() },
  });
  assert.deepEqual(answerElicitationForm(form, { behavior: "deny" }), { action: "decline" });
});

test("other ACP tools and required/mismatched Neon pairs do not receive special merging", () => {
  const otherTool = parseElicitationForm("normal", neonAskQuestion);
  assert.ok(otherTool);
  assert.equal(questions(otherTool).length, 4);

  const requiredChoice = parseElicitationForm("neon", {
    ...neonAskQuestion, requestedSchema: { ...neonAskQuestion.requestedSchema, required: ["q1"] },
  }, { antigravityAskQuestion: true });
  assert.ok(requiredChoice);
  assert.equal(questions(requiredChoice).length, 3);

  const mismatch = parseElicitationForm("neon", {
    ...neonAskQuestion,
    requestedSchema: { ...neonAskQuestion.requestedSchema, properties: {
      ...neonAskQuestion.requestedSchema.properties,
      q2_other: { type: "string", title: "Other", description: "A different question" },
    } },
  }, { antigravityAskQuestion: true });
  assert.ok(mismatch);
  assert.equal(questions(mismatch).length, 3);
});

test("Neon multi-select ask_question merges Other into a single multiSelect+allowOther tab without conflicting NONE_LABEL", () => {
  const multiNeon = {
    mode: "form",
    sessionId: "session-1",
    toolCallId: "question-multi",
    message: "The agent has 2 questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: { type: "string", title: "Single?", oneOf: [{ const: "1", title: "Yes" }, { const: "2", title: "No" }] },
        q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Single?" },
        q2: {
          type: "array",
          title: "Pick features?",
          minItems: 1,
          maxItems: 2,
          items: { anyOf: [{ const: "a", title: "Click" }, { const: "b", title: "Check" }, { const: "c", title: "Type" }] },
        },
        q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Pick features?" },
      },
    },
  };
  const form = parseElicitationForm("neon-multi", multiNeon, { antigravityAskQuestion: true });
  assert.ok(form);
  const rows = questions(form);
  assert.equal(rows.length, 2);
  const [q1Row, q2Row] = rows;
  assert.equal(q2Row!.multiSelect, true);
  assert.equal(q2Row!.allowOther, true);
  assert.deepEqual(
    q2Row!.options.map((o) => o.label.trim()),
    ["Click", "Check", "Type", "不填写"],
  );

  const yes = q1Row!.options[0]!.label;
  const [optClick, optCheck, optType, skipQ2] = q2Row!.options.map((o) => o.label);

  // 1. Multi-select only
  assert.deepEqual(answer(form, [yes, `${optClick}, ${optCheck}`]), {
    action: "accept",
    content: { q1: "1", q2: ["a", "b"] },
  });
  // 2. Write-in only (preserving comma in user input & avoiding collision with untagged option name)
  assert.deepEqual(answer(form, [yes, "Click, custom note"]), {
    action: "accept",
    content: { q1: "1", q2_other: "Click, custom note" },
  });
  // 3. Multi-select + write-in together in one tab
  assert.deepEqual(answer(form, [yes, `${optClick}, extra A, extra B`]), {
    action: "accept",
    content: { q1: "1", q2: ["a"], q2_other: "extra A, extra B" },
  });
  // 4. Explicit skip only omits q2 & q2_other
  assert.deepEqual(answer(form, [yes, skipQ2!]), {
    action: "accept",
    content: { q1: "1" },
  });
  // 5. Tolerates accidental skip selection alongside valid choice or write-in
  assert.deepEqual(answer(form, [yes, `${optType}, ${skipQ2}, custom`]), {
    action: "accept",
    content: { q1: "1", q2: ["c"], q2_other: "custom" },
  });
  // 6. Rejects out-of-bounds multi-select & duplicate & whitespace-only
  assert.throws(() => answer(form, [yes, `${optClick}, ${optCheck}, ${optType}`]));
  assert.throws(() => answer(form, [yes, `${optClick}, ${optClick}`]));
  assert.throws(() => answer(form, [yes, "   "]));
});

test("generic optional array omits redundant NONE_LABEL and tolerates accidental skip alongside selection", () => {
  const form = request(
    {
      tags: {
        type: "array",
        title: "Tags",
        items: { type: "string", enum: ["alpha", "beta"] },
      },
    },
    [],
  );
  const [tags] = questions(form);
  assert.equal(tags!.multiSelect, true);
  assert.deepEqual(
    tags!.options.map((o) => o.label),
    ["alpha", "beta", "不填写"],
  );
  assert.deepEqual(answer(form, ["不填写"]), { action: "accept", content: {} });
  assert.deepEqual(answer(form, ["alpha, 不填写"]), { action: "accept", content: { tags: ["alpha"] } });
  assert.deepEqual(answer(form, ["alpha, beta"]), { action: "accept", content: { tags: ["alpha", "beta"] } });
});
