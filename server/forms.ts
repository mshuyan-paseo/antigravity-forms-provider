import type { ProviderPermissionRequest } from "@getpaseo/plugin/server/provider";

type ContentValue = string | number | boolean | string[];
type Answers = Record<string, unknown>;
type Option = { label: string; description?: string; value?: string | boolean };
type Question = {
  header: string;
  question: string;
  options: { label: string; description?: string }[];
  allowEmpty: boolean;
  allowOther: boolean;
  multiSelect: boolean;
};

type Field = {
  question: Question;
  read(value: string): readonly [string, ContentValue][];
};

export interface ParsedElicitationForm {
  readonly permission: ProviderPermissionRequest;
  readonly fields: readonly Field[];
}

export type FormElicitationResult =
  | { action: "accept"; content: Record<string, ContentValue> }
  | { action: "decline" }
  | { action: "cancel" };

const MULTI_SEPARATOR = ", ";
const SKIP_LABEL = "不填写";
const NONE_LABEL = "不选任何选项";
// Native card preserves selected labels but trims typed responses before submitting.
const BUTTON_MARKER = "\u00a0";

function record(value: unknown): Answers | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Answers)
    : null;
}

function label(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function onlyKeys(value: Answers, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function uniqueLabel(text: string, labels: Iterable<string>): string {
  const set = new Set(labels);
  if (!set.has(text) && !(text in Object.prototype)) return text;
  let index = 2;
  while (set.has(`${text} (${index})`)) index++;
  return `${text} (${index})`;
}

function bounds(min: unknown, max: unknown, valid: (n: number) => boolean): [number, number] | null {
  if (min != null && (typeof min !== "number" || !valid(min))) return null;
  if (max != null && (typeof max !== "number" || !valid(max))) return null;
  const lo = min as number | undefined ?? -Infinity;
  const hi = max as number | undefined ?? Infinity;
  return lo <= hi ? [lo, hi] : null;
}

const lengthBound = (n: number) => Number.isSafeInteger(n) && n >= 0;

function parseOptions(untitled: unknown, titled: unknown): Option[] | null {
  if ((untitled == null) === (titled == null)) return null;
  const source = untitled ?? titled;
  if (!Array.isArray(source) || source.length === 0) return null;
  const values = new Set<string>();
  const labels = new Set<string>();
  const options: Option[] = [];
  for (const entry of source) {
    const item = titled == null ? null : record(entry);
    if (titled != null && (!item || !onlyKeys(item, ["const", "title", "description", "_meta"]))) {
      return null;
    }
    const value = item ? item.const : entry;
    const title = label(item ? item.title : value);
    if (typeof value !== "string" || !title || values.has(value)) return null;
    const optionLabel = uniqueLabel(title, labels);
    const description = label(item?.description);
    labels.add(optionLabel);
    values.add(value);
    options.push({ label: optionLabel, value, ...(description ? { description } : {}) });
  }
  return options;
}

function parseMultiSchemaChoices(schema: Answers): { choices: Option[]; min: number; max: number } | null {
  const range = bounds(schema.minItems, schema.maxItems, lengthBound);
  const items = record(schema.items);
  if (!range || !items) return null;
  const [min, max] = range;
  const choices = items.type === "string" && onlyKeys(items, ["type", "enum", "_meta"])
    ? parseOptions(items.enum, null)
    : onlyKeys(items, ["anyOf", "_meta"]) ? parseOptions(null, items.anyOf) : null;
  // Paseo joins cosmetic labels with ", " on PC and iOS. Refuse ambiguous splits.
  if (!choices || min > choices.length || max === 0 || choices.some(({ label }) => label.includes(MULTI_SEPARATOR))) {
    return null;
  }
  return { choices, min, max };
}

function compileField(key: string, schema: Answers, question: Question, required: boolean): Field | null {
  const base = ["type", "title", "description", "default", "_meta"];
  let readScalar: ((input: string) => ContentValue) | undefined;
  let readArray: ((input: string, skip?: string) => readonly [string, ContentValue][]) | undefined;
  let options: Option[] = [];
  let emptyLabel: string | undefined;

  function invalid(): never {
    throw new Error(`Invalid answer for ${question.header}`);
  }

  switch (schema.type) {
    case "string": {
      if (!onlyKeys(schema, [...base, "enum", "oneOf", "minLength", "maxLength", "pattern", "format"])) return null;
      // Arbitrary regexes and specialized formats cannot be faithfully enforced by this card.
      if (schema.pattern != null || schema.format != null) return null;
      const range = bounds(schema.minLength, schema.maxLength, lengthBound);
      if (!range) return null;
      const [min, max] = range;
      const validLength = (text: string) => {
        const length = Array.from(text).length;
        return length >= min && length <= max;
      };
      if (schema.enum != null || schema.oneOf != null) {
        const choices = parseOptions(schema.enum, schema.oneOf);
        if (!choices || choices.some((choice) => !validLength(choice.value as string))) return null;
        options = choices;
        readScalar = (input) => (choices.find((choice) => choice.label === input)?.value as string | undefined) ?? invalid();
      } else {
        if (max === 0) return null;
        readScalar = (input) => input.trim() && validLength(input) ? input : invalid();
      }
      break;
    }
    case "boolean": {
      if (!onlyKeys(schema, base)) return null;
      options = [{ label: "是", value: true }, { label: "否", value: false }];
      readScalar = (input) => options.find((choice) => choice.label === input)?.value as boolean | undefined ?? invalid();
      break;
    }
    case "integer":
    case "number": {
      if (!onlyKeys(schema, [...base, "minimum", "maximum"])) return null;
      const range = bounds(schema.minimum, schema.maximum, Number.isFinite);
      if (!range) return null;
      const [min, max] = range;
      const integer = schema.type === "integer";
      readScalar = (input) => {
        if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(input)) return invalid();
        const value = Number(input);
        if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value)) || value < min || value > max) {
          return invalid();
        }
        return value;
      };
      break;
    }
    case "array": {
      if (!onlyKeys(schema, [...base, "items", "minItems", "maxItems"])) return null;
      const multi = parseMultiSchemaChoices(schema);
      if (!multi) return null;
      const { choices, min, max } = multi;
      question.multiSelect = true;
      options = choices;
      if (required && min <= 0) emptyLabel = uniqueLabel(NONE_LABEL, options.map(({ label }) => label));
      readArray = (input, skipLabel) => {
        const rawSelections = input.split(MULTI_SEPARATOR);
        const selections = !required && skipLabel
          ? rawSelections.filter((item) => item !== skipLabel)
          : rawSelections;
        if (!required && skipLabel && selections.length === 0 && rawSelections.length > 0) {
          return [];
        }
        if (emptyLabel !== undefined && selections.length === 1 && selections[0] === emptyLabel) {
          return [[key, []]];
        }
        if (selections.length < min || selections.length > max || new Set(selections).size !== selections.length) {
          return invalid();
        }
        return [[
          key,
          selections.map((selection) => (
            (choices.find((choice) => choice.label === selection)?.value as string | undefined) ?? invalid()
          )),
        ]];
      };
      break;
    }
    default:
      return null;
  }

  question.options = options.map(({ label, description }) => ({ label, ...(description ? { description } : {}) }));
  if (emptyLabel !== undefined) question.options.push({ label: emptyLabel });
  let skip: string | undefined;
  if (!required) {
    // The min-version cards trim typed responses but not selected labels. The trailing NBSP
    // keeps an explicit Skip separate from typing the same words into optional text fields.
    // An option also keeps Dismiss from auto-submitting as it does on all-empty text cards.
    question.allowOther = options.length === 0;
    skip = question.allowOther
      ? `${SKIP_LABEL}${BUTTON_MARKER}`
      : uniqueLabel(SKIP_LABEL, question.options.map(({ label }) => label));
    question.options.push({ label: skip });
  }
  return {
    question,
    read(input) {
      if (readArray) return readArray(input, skip);
      return input === skip ? [] : [[key, readScalar!(input)]];
    },
  };
}

type AntigravityPair =
  | { kind: "single"; otherKey: string; choices: Option[] }
  | { kind: "multi"; otherKey: string; choices: Option[]; min: number; max: number };

function findAntigravityPairs(properties: Answers, required: readonly unknown[]): Map<string, AntigravityPair> {
  const pairs = new Map<string, AntigravityPair>();
  for (const [key, raw] of Object.entries(properties)) {
    if (!/^q[1-9]\d*$/.test(key)) continue;
    const otherKey = `${key}_other`;
    if (required.includes(key) || required.includes(otherKey) || !Object.hasOwn(properties, otherKey)) continue;
    const choice = record(raw);
    const other = record(properties[otherKey]);
    // Match only the optional scalar/array pair emitted by the native ask_question tool.
    // Keep stricter or different schemas on the generic path rather than bypass their requirements.
    if (!choice || typeof choice.title !== "string" || !label(choice.title) ||
      !other || other.type !== "string" || other.title !== "Other" ||
      other.description !== `Optional free-form answer to: ${choice.title}` ||
      !onlyKeys(other, ["type", "title", "description", "_meta"])) continue;

    if (choice.type === "string" && onlyKeys(choice, ["type", "title", "description", "oneOf", "_meta"])) {
      const choices = parseOptions(null, choice.oneOf);
      if (choices) pairs.set(key, { kind: "single", otherKey, choices });
    } else if (choice.type === "array" && onlyKeys(choice, ["type", "title", "description", "items", "minItems", "maxItems", "_meta"])) {
      const multi = parseMultiSchemaChoices(choice);
      if (multi) pairs.set(key, { kind: "multi", otherKey, ...multi });
    }
  }
  return pairs;
}

function compileAntigravitySinglePair(
  key: string,
  pair: Extract<AntigravityPair, { kind: "single" }>,
  question: Question,
): Field {
  const options = pair.choices.map((choice) => ({ ...choice, label: `${choice.label}${BUTTON_MARKER}` }));
  const skip = `${uniqueLabel(SKIP_LABEL, pair.choices.map((choice) => choice.label))}${BUTTON_MARKER}`;
  question.allowOther = true;
  question.options = options.map(({ label, description }) => ({ label, ...(description ? { description } : {}) }));
  question.options.push({ label: skip });
  return {
    question,
    read(input) {
      if (input === skip) return [];
      const selected = options.find(({ label }) => label === input);
      if (typeof selected?.value === "string") return [[key, selected.value]];
      if (input.length > 0 && input === input.trim()) return [[pair.otherKey, input]];
      throw new Error(`Invalid answer for ${question.header}`);
    },
  };
}

function compileAntigravityMultiPair(
  key: string,
  pair: Extract<AntigravityPair, { kind: "multi" }>,
  question: Question,
): Field {
  const options = pair.choices.map((choice) => ({ ...choice, label: `${choice.label}${BUTTON_MARKER}` }));
  const skip = `${uniqueLabel(SKIP_LABEL, pair.choices.map((choice) => choice.label))}${BUTTON_MARKER}`;
  question.multiSelect = true;
  question.allowOther = true;
  question.options = options.map(({ label, description }) => ({ label, ...(description ? { description } : {}) }));
  question.options.push({ label: skip });
  return {
    question,
    read(input) {
      const parts = input.split(MULTI_SEPARATOR);
      let idx = 0;
      const selected: Option[] = [];
      const seen = new Set<string>();
      let sawSkip = false;
      while (idx < parts.length) {
        const part = parts[idx]!;
        if (part === skip) {
          sawSkip = true;
          idx++;
          continue;
        }
        const match = options.find((opt) => opt.label === part);
        if (!match) break;
        if (seen.has(match.label)) {
          throw new Error(`Invalid answer for ${question.header}`);
        }
        seen.add(match.label);
        selected.push(match);
        idx++;
      }
      const otherText = parts.slice(idx).join(MULTI_SEPARATOR);
      if (otherText.length > 0 && otherText !== otherText.trim()) {
        throw new Error(`Invalid answer for ${question.header}`);
      }
      if (selected.length === 0 && otherText.length === 0) {
        if (sawSkip) return [];
        throw new Error(`Invalid answer for ${question.header}`);
      }
      if (selected.length > 0 && (selected.length < pair.min || selected.length > pair.max)) {
        throw new Error(`Invalid answer for ${question.header}`);
      }
      const entries: [string, ContentValue][] = [];
      if (selected.length > 0) {
        entries.push([key, selected.map((opt) => opt.value as string)]);
      }
      if (otherText.length > 0) {
        entries.push([pair.otherKey, otherText]);
      }
      return entries;
    },
  };
}

/** Translate only forms for which the native Paseo answer wire format is reversible. */
export function parseElicitationForm(
  requestId: string,
  params: unknown,
  formOptions?: { antigravityAskQuestion?: boolean },
): ParsedElicitationForm | null {
  const input = record(params);
  const schema = record(input?.requestedSchema);
  const message = label(input?.message);
  const properties = record(schema?.properties);
  if (input?.mode !== "form" || !schema || !message || !properties || (schema.type != null && schema.type !== "object")) {
    return null;
  }
  if (!onlyKeys(schema, ["type", "title", "description", "properties", "required", "additionalProperties", "_meta"])) {
    return null;
  }
  if (schema.additionalProperties != null && schema.additionalProperties !== false && schema.additionalProperties !== true) {
    return null;
  }
  const entries = Object.entries(properties);
  if (entries.length === 0) return null;
  const required = schema.required ?? [];
  if (!Array.isArray(required) || required.some((key) => typeof key !== "string" || !Object.hasOwn(properties, key))) {
    return null;
  }

  const fields: Field[] = [];
  const headers = new Set<string>();
  const pairs = formOptions?.antigravityAskQuestion === true ? findAntigravityPairs(properties, required) : undefined;
  const companionKeys = new Set([...(pairs?.values() ?? [])].map(({ otherKey }) => otherKey));
  for (const [key, raw] of entries) {
    if (companionKeys.has(key)) continue;
    const definition = record(raw);
    if (!definition) return null;
    const title = label(definition.title) ?? label(key);
    if (!title) return null;
    const header = uniqueLabel(title, headers);
    headers.add(header);
    const fieldPrompt = label(definition.description) ?? title;
    const question: Question = {
      header,
      question: fields.length === 0
        ? [...new Set([message, label(schema.description), fieldPrompt].filter(Boolean))].join("\n\n")
        : fieldPrompt,
      options: [],
      allowEmpty: false,
      allowOther: false,
      multiSelect: false,
    };
    const pair = pairs?.get(key);
    const field = pair
      ? (pair.kind === "single"
        ? compileAntigravitySinglePair(key, pair, question)
        : compileAntigravityMultiPair(key, pair, question))
      : compileField(key, definition, question, required.includes(key));
    if (!field) return null;
    fields.push(field);
  }

  return {
    permission: {
      id: requestId,
      kind: "question",
      name: "Ask question",
      title: label(schema.title) ?? "Antigravity",
      description: message,
      input: { questions: fields.map(({ question }) => ({ ...question, options: question.options.map((option) => ({ ...option })) })) },
    },
    fields,
  };
}

/** Never infer omitted user input, even when the schema provides a default. */
export function answerElicitationForm(form: ParsedElicitationForm, response: unknown): FormElicitationResult {
  const input = record(response);
  if (input?.behavior === "deny") return { action: "decline" };
  const answers = record(record(input?.updatedInput)?.answers);
  if (input?.behavior !== "allow" || !answers || Object.keys(answers).length !== form.fields.length) {
    throw new Error("Incomplete question form answer");
  }
  const values: [string, ContentValue][] = [];
  for (const field of form.fields) {
    const header = field.question.header;
    const value = Object.hasOwn(answers, header) ? answers[header] : undefined;
    if (typeof value !== "string") throw new Error("Incomplete question form answer");
    values.push(...field.read(value));
  }
  return { action: "accept", content: Object.fromEntries(values) };
}
