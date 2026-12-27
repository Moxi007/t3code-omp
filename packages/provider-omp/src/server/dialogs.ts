import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import type { ProviderAdapterRuntimeRequestResponseInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Predicate from "effect/Predicate";

export type OmpDialog = (
  | {
      kind: "approval";
      requestKind: "command" | "file-change";
      title: string;
      readonly options?: ReadonlyArray<ProviderApprovalOption> | undefined;
      readonly isPlanApproval?: true | undefined;
      readonly planFilePath?: string | undefined;
      readonly planPreview?: string | undefined;
    }
  | { kind: "user-input"; questions: ReadonlyArray<OrchestrationV2UserInputQuestion> }
) & {
  respond: (input: ProviderAdapterRuntimeRequestResponseInput) => Record<string, unknown>;
};

type QuestionOption = OrchestrationV2UserInputQuestion["options"][number];

function text(value: unknown): string | undefined {
  if (Predicate.isString(value)) return value;
  return undefined;
}

function trimmed(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  const clean = raw.trim();
  return clean.length > 0 ? clean : undefined;
}

function list(value: unknown): ReadonlyArray<unknown> | undefined {
  if (Array.isArray(value)) return value;
  return undefined;
}

function stringList(value: unknown): ReadonlyArray<string> | undefined {
  const items = list(value);
  if (items === undefined) return undefined;
  const strings: string[] = [];
  for (const item of items) {
    if (!Predicate.isString(item)) return undefined;
    strings.push(item);
  }
  return strings;
}

function ownAnswer(answers: unknown, id: string): unknown {
  return Predicate.isObject(answers) && Object.hasOwn(answers, id) ? answers[id] : undefined;
}

function cancelled(id: string): Record<string, unknown> {
  return { type: "extension_ui_response", id, cancelled: true };
}

function response(id: string, body: Record<string, unknown>): Record<string, unknown> {
  return { type: "extension_ui_response", id, ...body };
}

function isDismissal(input: ProviderAdapterRuntimeRequestResponseInput): boolean {
  const decision = input.decision;
  return decision === "cancel" || decision === "decline";
}

const FILE_CHANGE_TOOLS: Readonly<Record<string, true>> = {
  edit: true,
  write: true,
  ast_edit: true,
};

export function approvalToolName(title: string): string | undefined {
  const raw = title.trim();
  const confirmTool = /^Allow (\S+)\?$/.exec(raw)?.[1];
  if (confirmTool !== undefined) return confirmTool;
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
  return /^Allow tool:\s*(.+)$/.exec(firstLine.trim())?.[1]?.trim() || undefined;
}

function approvalRequestKind(title: string): "command" | "file-change" {
  const tool = approvalToolName(title);
  return tool !== undefined && Object.hasOwn(FILE_CHANGE_TOOLS, tool) ? "file-change" : "command";
}

interface ApprovalChoices {
  readonly once: string;
  readonly session: string | undefined;
  readonly grant: string | undefined;
  readonly always: string | undefined;
  readonly deny: string;
}

// OMP's tool approval select offers: optional cached grants, Approve (or Approve Once),
// optional "Approve <tool> for this session", and Deny. Unknown labels are never selected.
function approvalChoices(options: ReadonlyArray<string>): ApprovalChoices | undefined {
  const deny = options.includes("Deny") ? "Deny" : undefined;
  if (deny === undefined) return undefined;
  const hasGrants = options.includes("Approve Once");
  const once = hasGrants ? "Approve Once" : options.includes("Approve") ? "Approve" : undefined;
  if (once === undefined) return undefined;
  const session = options.find((label) => /^Approve .+ for this session$/.test(label));
  const grantLabels = hasGrants
    ? options.filter(
        (label) =>
          label !== once &&
          label !== deny &&
          label !== session &&
          !label.startsWith("Always Approve") &&
          (label === "Approve" || label.startsWith("Approve ")),
      )
    : [];
  const alwaysLabels = hasGrants
    ? options.filter((label) => label.startsWith("Always Approve"))
    : [];
  const preferredGrant =
    grantLabels.find((label) => !label.startsWith("Approve Directory:")) ?? grantLabels[0];
  const preferredAlways =
    alwaysLabels.find((label) => !label.startsWith("Always Approve Directory:")) ?? alwaysLabels[0];
  return {
    once,
    session,
    grant: preferredGrant,
    always: preferredAlways,
    deny,
  };
}

const PLAN_APPROVE = "Approve and execute";
const PLAN_REFINE = "Refine plan";

function planApproval(id: string, title: string, planFilePath: string | undefined): OmpDialog {
  const split = title.indexOf("\n\n");
  const planPreview = split >= 0 ? title.slice(split + 2).trim() || undefined : undefined;
  return {
    kind: "approval",
    requestKind: "command",
    title,
    options: [
      { decision: "accept", label: PLAN_APPROVE },
      { decision: "decline", label: PLAN_REFINE },
    ],
    isPlanApproval: true,
    ...(planFilePath !== undefined ? { planFilePath } : {}),
    ...(planPreview !== undefined ? { planPreview } : {}),
    respond: (input) => {
      switch (input.decision) {
        case "accept":
        case "acceptForSession":
        case "acceptAlways":
          return response(id, { value: PLAN_APPROVE });
        case "decline":
          return response(id, { value: PLAN_REFINE });
        case "cancel":
        case undefined:
        default:
          return cancelled(id);
      }
    },
  };
}

function approvalOptions(
  choices: ApprovalChoices,
): ReadonlyArray<ProviderApprovalOption> | undefined {
  if (choices.session === undefined && choices.grant === undefined) {
    return [
      { decision: "accept", label: choices.once },
      { decision: "decline", label: choices.deny },
    ];
  }
  if (choices.always !== undefined) {
    return [
      { decision: "accept", label: choices.once },
      { decision: "acceptForSession", label: choices.session ?? choices.grant! },
      { decision: "acceptAlways", label: choices.always },
      { decision: "decline", label: choices.deny },
    ];
  }
  // Omit options for standard session-grant selects so Web/Mobile keep localized default labels.
  return undefined;
}

function approveSelect(
  id: string,
  title: string,
  rawTitle: string,
  choices: ApprovalChoices,
): OmpDialog {
  const options = approvalOptions(choices);
  return {
    kind: "approval",
    requestKind: approvalRequestKind(rawTitle),
    title,
    ...(options === undefined ? {} : { options }),
    respond: (input) => {
      switch (input.decision) {
        case "accept":
          return response(id, { value: choices.once });
        case "acceptForSession":
          return response(id, { value: choices.session ?? choices.grant ?? choices.once });
        case "acceptAlways":
          return response(id, {
            value: choices.always ?? choices.session ?? choices.grant ?? choices.once,
          });
        case "decline":
          return response(id, { value: choices.deny });
        case "cancel":
        case undefined:
        default:
          return cancelled(id);
      }
    },
  };
}

function parseApprovalSelect(
  id: string,
  rawTitle: string,
  title: string,
  options: ReadonlyArray<string>,
  frame: Record<string, unknown>,
): OmpDialog | undefined {
  const planFilePath = frame["planFilePath"];
  if (planFilePath !== undefined && !Predicate.isString(planFilePath)) return undefined;
  if (planFilePath !== undefined || title.startsWith("Approve plan ")) {
    if (!options.includes(PLAN_APPROVE) || !options.includes(PLAN_REFINE)) return undefined;
    return planApproval(id, title, planFilePath);
  }
  const choices = approvalChoices(options);
  return choices === undefined ? undefined : approveSelect(id, title, rawTitle, choices);
}

function parseConfirm(id: string, frame: Record<string, unknown>): OmpDialog | undefined {
  const rawTitle = text(frame["title"]);
  if (rawTitle === undefined) return undefined;
  const rawMessage = frame["message"];
  if (rawMessage !== undefined && !Predicate.isString(rawMessage)) return undefined;
  const title = trimmed(rawTitle);
  const message = rawMessage === undefined ? undefined : trimmed(rawMessage);
  const fullTitle =
    title === undefined
      ? message
      : message === undefined || message === title
        ? title
        : `${title}\n\n${message}`;
  if (fullTitle === undefined) return undefined;
  return {
    kind: "approval",
    requestKind: approvalRequestKind(rawTitle),
    title: fullTitle,
    options: [
      { decision: "accept", label: "Approve" },
      { decision: "decline", label: "Deny" },
    ],
    respond: (input) => {
      switch (input.decision) {
        case "accept":
        case "acceptForSession":
        case "acceptAlways":
          return response(id, { confirmed: true });
        case "decline":
          return response(id, { confirmed: false });
        case "cancel":
        case undefined:
        default:
          return cancelled(id);
      }
    },
  };
}

function parseValueResponse(
  id: string,
  questionId: string,
  input: ProviderAdapterRuntimeRequestResponseInput,
): Record<string, unknown> {
  if (isDismissal(input)) return cancelled(id);
  const answers = input.answers;
  if (!Predicate.isObject(answers)) return cancelled(id);
  const answer = ownAnswer(answers, questionId);
  if (!Predicate.isString(answer)) return cancelled(id);
  return response(id, { value: answer });
}

function parsePlainSelect(
  id: string,
  rawTitle: string,
  options: ReadonlyArray<string>,
  frame: Record<string, unknown>,
): OmpDialog | undefined {
  const marker = frame["selectionMarker"];
  if (marker !== undefined && marker !== "radio") return undefined;
  if (frame["checkedIndices"] !== undefined || frame["markableCount"] !== undefined) {
    return undefined;
  }
  if (new Set(options).size !== options.length) return undefined;
  const detailsValue = frame["optionDetails"];
  const descriptions: Array<string | undefined> = [];
  if (detailsValue !== undefined) {
    const details = list(detailsValue);
    if (details === undefined || details.length !== options.length) return undefined;
    for (const entry of details) {
      if (!Predicate.isObject(entry)) return undefined;
      const description = entry["description"];
      if (description !== undefined && !Predicate.isString(description)) return undefined;
      descriptions.push(description === undefined ? undefined : trimmed(description));
    }
  }
  const questionOptions: QuestionOption[] = options.map((option, index) => {
    const label = trimmed(option) ?? "Empty value";
    const description = descriptions[index] ?? label;
    return { label, description, value: option };
  });
  const questionId = id.trim();
  const title = trimmed(rawTitle) ?? "Question";
  const questions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [
    {
      id: questionId,
      header: "Question",
      question: title,
      options: questionOptions,
      allowCustomAnswer: false,
      required: true,
    },
  ];
  return {
    kind: "user-input",
    questions,
    respond: (input) => {
      if (isDismissal(input)) return cancelled(id);
      const answer = ownAnswer(input.answers, questionId);
      if (!Predicate.isString(answer) || !options.includes(answer)) return cancelled(id);
      return response(id, { value: answer });
    },
  };
}

function parseSelect(id: string, frame: Record<string, unknown>): OmpDialog | undefined {
  const approval = frame["approval"];
  if (approval !== undefined && typeof approval !== "boolean") return undefined;
  const rawTitle = text(frame["title"]);
  if (rawTitle === undefined) return undefined;
  const options = stringList(frame["options"]);
  if (options === undefined || options.length === 0) return undefined;
  if (approval === true) {
    const title = trimmed(rawTitle);
    if (title === undefined) return undefined;
    return parseApprovalSelect(id, rawTitle, title, options, frame);
  }
  return parsePlainSelect(id, rawTitle, options, frame);
}

function parseInput(id: string, frame: Record<string, unknown>): OmpDialog | undefined {
  const rawTitle = text(frame["title"]);
  if (rawTitle === undefined) return undefined;
  const placeholderValue = frame["placeholder"];
  if (placeholderValue !== undefined && !Predicate.isString(placeholderValue)) return undefined;
  const secret = frame["secret"];
  if (secret !== undefined && typeof secret !== "boolean") return undefined;
  // T3 has no masked answer field, so do not show secret input in plain text.
  if (secret === true) return undefined;
  const title = trimmed(rawTitle) ?? "Question";
  const placeholder = placeholderValue === undefined ? undefined : trimmed(placeholderValue);
  const questionId = id.trim();
  const questions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [
    {
      id: questionId,
      header: placeholder === undefined ? "Question" : title,
      question: placeholder ?? title,
      options: [],
      allowCustomAnswer: true,
      required: false,
    },
  ];
  return {
    kind: "user-input",
    questions,
    respond: (input) => parseValueResponse(id, questionId, input),
  };
}

function parseEditor(id: string, frame: Record<string, unknown>): OmpDialog | undefined {
  const rawTitle = text(frame["title"]);
  if (rawTitle === undefined) return undefined;
  const prefill = frame["prefill"];
  if (prefill !== undefined && !Predicate.isString(prefill)) return undefined;
  const promptStyle = frame["promptStyle"];
  if (promptStyle !== undefined && typeof promptStyle !== "boolean") return undefined;
  const title = trimmed(rawTitle) ?? "Question";
  const questionId = id.trim();
  const questions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [
    {
      id: questionId,
      header: "Question",
      question: title,
      options: [],
      allowCustomAnswer: true,
      initialAnswer: prefill ?? "",
      required: false,
    },
  ];
  return {
    kind: "user-input",
    questions,
    respond: (input) => parseValueResponse(id, questionId, input),
  };
}

interface AskQuestionPlan {
  readonly answerId: string;
  readonly nativeId: string;
  readonly labels: ReadonlyArray<string>;
  readonly multi: boolean;
}

function askAnswer(plan: AskQuestionPlan, value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return { id: plan.nativeId, selectedOptions: [] };
  if (plan.multi) {
    if (Predicate.isString(value)) {
      const custom = value.trim();
      return custom.length === 0
        ? { id: plan.nativeId, selectedOptions: [] }
        : { id: plan.nativeId, selectedOptions: [], customInput: custom };
    }
    const selected = stringList(value);
    if (selected === undefined) return undefined;
    const seen = new Set<string>();
    for (const label of selected) {
      if (!plan.labels.includes(label) || seen.has(label)) return undefined;
      seen.add(label);
    }
    return { id: plan.nativeId, selectedOptions: selected };
  }
  if (!Predicate.isString(value)) return undefined;
  if (plan.labels.includes(value)) {
    return { id: plan.nativeId, selectedOptions: [value] };
  }
  const custom = value.trim();
  return custom.length === 0
    ? { id: plan.nativeId, selectedOptions: [] }
    : { id: plan.nativeId, selectedOptions: [], customInput: custom };
}

function parseAsk(id: string, frame: Record<string, unknown>): OmpDialog | undefined {
  const rawQuestions = list(frame["questions"]);
  if (rawQuestions === undefined || rawQuestions.length === 0) return undefined;
  const questions: OrchestrationV2UserInputQuestion[] = [];
  const plans: AskQuestionPlan[] = [];
  const usedIds = new Set<string>();
  for (const rawQuestion of rawQuestions) {
    if (!Predicate.isObject(rawQuestion)) return undefined;
    const nativeId = text(rawQuestion["id"]);
    if (nativeId === undefined) return undefined;
    const answerId = nativeId.trim();
    if (answerId.length === 0 || usedIds.has(answerId)) return undefined;
    const questionValue = rawQuestion["question"];
    if (!Predicate.isString(questionValue)) return undefined;
    const headerValue = rawQuestion["header"];
    if (headerValue !== undefined && !Predicate.isString(headerValue)) return undefined;
    const multiValue = rawQuestion["multi"];
    if (multiValue !== undefined && typeof multiValue !== "boolean") return undefined;
    const rawOptions = list(rawQuestion["options"]);
    if (rawOptions === undefined) return undefined;
    const labels: string[] = [];
    const questionOptions: QuestionOption[] = [];
    for (const [index, rawOption] of rawOptions.entries()) {
      if (!Predicate.isObject(rawOption)) return undefined;
      const rawLabel = text(rawOption["label"]);
      if (rawLabel === undefined || labels.includes(rawLabel)) return undefined;
      labels.push(rawLabel);
      const label = trimmed(rawLabel) ?? `Option ${index + 1}`;
      const descriptionValue = rawOption["description"];
      if (descriptionValue !== undefined && !Predicate.isString(descriptionValue)) return undefined;
      const description =
        descriptionValue === undefined ? label : (trimmed(descriptionValue) ?? label);
      const previewValue = rawOption["preview"];
      if (previewValue !== undefined && !Predicate.isString(previewValue)) return undefined;
      questionOptions.push({
        label,
        description,
        value: rawLabel,
        ...(previewValue !== undefined && previewValue.trim().length > 0
          ? { preview: previewValue }
          : {}),
      });
    }
    const header = trimmed(headerValue) ?? "Question";
    const questionText = trimmed(questionValue) ?? header;
    usedIds.add(answerId);
    questions.push({
      id: answerId,
      header,
      question: questionText,
      options: questionOptions,
      allowCustomAnswer: true,
      ...(multiValue === true ? { multiSelect: true } : {}),
    });
    plans.push({
      answerId,
      nativeId,
      labels,
      multi: multiValue === true,
    });
  }
  return {
    kind: "user-input",
    questions,
    respond: (input) => {
      if (isDismissal(input)) return cancelled(id);
      const answers = input.answers;
      if (!Predicate.isObject(answers)) return cancelled(id);
      const results: Array<Record<string, unknown>> = [];
      for (const plan of plans) {
        const answer = askAnswer(plan, ownAnswer(answers, plan.answerId));
        if (answer === undefined) return cancelled(id);
        results.push(answer);
      }
      return response(id, { answers: results });
    },
  };
}

// HTML form method: a small semantic reader for OMP's <form> dialect.

type HtmlNode = HtmlElement | HtmlText;

interface HtmlElement {
  readonly kind: "element";
  readonly tag: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: Array<HtmlNode>;
}

interface HtmlText {
  readonly kind: "text";
  readonly text: string;
}

const VOID_ELEMENTS: Readonly<Record<string, true>> = {
  area: true,
  base: true,
  br: true,
  col: true,
  embed: true,
  hr: true,
  img: true,
  input: true,
  link: true,
  meta: true,
  param: true,
  source: true,
  track: true,
  wbr: true,
};
const RAW_SKIP_ELEMENTS: Readonly<Record<string, true>> = {
  script: true,
  style: true,
  template: true,
  title: true,
};
const CONTROL_TAGS: Readonly<Record<string, true>> = {
  input: true,
  select: true,
  textarea: true,
};
const IGNORED_INPUT_TYPES: Readonly<Record<string, true>> = {
  button: true,
  file: true,
  image: true,
  reset: true,
  submit: true,
};
const BLOCK_WALK_TAGS: Readonly<Record<string, true>> = {
  address: true,
  article: true,
  aside: true,
  blockquote: true,
  dd: true,
  div: true,
  dl: true,
  dt: true,
  figcaption: true,
  figure: true,
  footer: true,
  form: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  header: true,
  li: true,
  main: true,
  nav: true,
  ol: true,
  p: true,
  pre: true,
  section: true,
  summary: true,
  ul: true,
};
const CARD_TEXT_BLOCK_TAGS: Readonly<Record<string, true>> = {
  p: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  summary: true,
  legend: true,
};
const SKIPPED_WALK_TAGS: Readonly<Record<string, true>> = {
  button: true,
  head: true,
  iframe: true,
  img: true,
  link: true,
  meta: true,
  noscript: true,
  option: true,
  svg: true,
};

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  bull: "\u2022",
  copy: "\u00a9",
  darr: "\u2193",
  gt: ">",
  hellip: "\u2026",
  larr: "\u2190",
  ldquo: "\u201c",
  lsquo: "\u2018",
  lt: "<",
  middot: "\u00b7",
  nbsp: "\u00a0",
  ndash: "\u2013",
  quot: '"',
  rarr: "\u2192",
  rdquo: "\u201d",
  reg: "\u00ae",
  rsquo: "\u2019",
  times: "\u00d7",
  trade: "\u2122",
  uarr: "\u2191",
};

function decodeEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]+);/g,
    (match: string, entity: string) => {
      if (entity.startsWith("#")) {
        const hex = entity[1] === "x" || entity[1] === "X";
        const code = Number.parseInt(hex ? entity.slice(2) : entity.slice(1), hex ? 16 : 10);
        if (
          !Number.isFinite(code) ||
          code <= 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return "\ufffd";
        }
        return String.fromCodePoint(code);
      }
      const key = entity.toLowerCase();
      const named = Object.hasOwn(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : undefined;
      return named ?? match;
    },
  );
}

function readNameEnd(html: string, start: number): number {
  let index = start;
  while (index < html.length) {
    const ch = html[index];
    if (ch === undefined || /\s/.test(ch) || ch === "/" || ch === ">" || ch === "=" || ch === "<") {
      break;
    }
    index += 1;
  }
  return index;
}

interface ParsedOpenTag {
  readonly tag: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly selfClosing: boolean;
  readonly end: number;
}

function parseOpenTag(html: string, start: number): ParsedOpenTag | undefined {
  let index = start + 1;
  const nameEnd = readNameEnd(html, index);
  if (nameEnd === index) return undefined;
  const tag = html.slice(index, nameEnd).toLowerCase();
  index = nameEnd;
  const attributes = new Map<string, string>();
  let selfClosing = false;
  while (index < html.length) {
    let ch = html[index];
    while (ch !== undefined && /\s/.test(ch)) {
      index += 1;
      ch = html[index];
    }
    if (ch === undefined) break;
    if (ch === ">") {
      index += 1;
      return { tag, attributes, selfClosing, end: index };
    }
    if (ch === "/") {
      if (html[index + 1] === ">") {
        selfClosing = true;
        index += 2;
        return { tag, attributes, selfClosing, end: index };
      }
      index += 1;
      continue;
    }
    const attrStart = index;
    while (index < html.length) {
      const c = html[index];
      if (c === undefined || /\s/.test(c) || c === "=" || c === ">" || c === "/") break;
      index += 1;
    }
    if (index === attrStart) {
      index += 1;
      continue;
    }
    const attrName = html.slice(attrStart, index).toLowerCase();
    ch = html[index];
    while (ch !== undefined && /\s/.test(ch)) {
      index += 1;
      ch = html[index];
    }
    let value = "";
    if (html[index] === "=") {
      index += 1;
      ch = html[index];
      while (ch !== undefined && /\s/.test(ch)) {
        index += 1;
        ch = html[index];
      }
      const quote = html[index];
      if (quote === '"' || quote === "'") {
        index += 1;
        const valueEnd = html.indexOf(quote, index);
        const end = valueEnd < 0 ? html.length : valueEnd;
        value = html.slice(index, end);
        index = valueEnd < 0 ? html.length : valueEnd + 1;
      } else {
        const valueStart = index;
        while (index < html.length) {
          const c = html[index];
          if (c === undefined || /\s/.test(c) || c === ">") break;
          index += 1;
        }
        value = html.slice(valueStart, index);
      }
    }
    if (!attributes.has(attrName)) attributes.set(attrName, decodeEntities(value));
  }
  return { tag, attributes, selfClosing, end: html.length };
}

function findRawEnd(
  html: string,
  from: number,
  tag: string,
): { readonly contentEnd: number; readonly end: number } {
  let search = from;
  while (search < html.length) {
    const open = html.indexOf("</", search);
    if (open < 0) return { contentEnd: html.length, end: html.length };
    const nameEnd = readNameEnd(html, open + 2);
    if (html.slice(open + 2, nameEnd).toLowerCase() === tag) {
      const close = html.indexOf(">", nameEnd);
      return { contentEnd: open, end: close < 0 ? html.length : close + 1 };
    }
    search = nameEnd > open + 2 ? nameEnd : open + 2;
  }
  return { contentEnd: html.length, end: html.length };
}

function appendText(parent: HtmlElement, textValue: string): void {
  if (textValue.length === 0) return;
  parent.children.push({ kind: "text", text: textValue });
}

function parseHtmlTree(html: string): HtmlElement {
  const root: HtmlElement = {
    kind: "element",
    tag: "#document",
    attributes: new Map(),
    children: [],
  };
  const stack: HtmlElement[] = [root];
  const current = (): HtmlElement => stack[stack.length - 1] ?? root;
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf("<", index);
    if (lt < 0) {
      appendText(current(), decodeEntities(html.slice(index)));
      break;
    }
    if (lt > index) appendText(current(), decodeEntities(html.slice(index, lt)));
    index = lt;
    if (html.startsWith("<!--", index)) {
      const end = html.indexOf("-->", index + 4);
      index = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!", index) || html.startsWith("<?", index)) {
      const end = html.indexOf(">", index + 2);
      index = end < 0 ? html.length : end + 1;
      continue;
    }
    if (html[index + 1] === "/") {
      const nameEnd = readNameEnd(html, index + 2);
      const tag = html.slice(index + 2, nameEnd).toLowerCase();
      const close = html.indexOf(">", nameEnd);
      index = close < 0 ? html.length : close + 1;
      if (tag.length > 0) {
        for (let at = stack.length - 1; at > 0; at -= 1) {
          if (stack[at]?.tag === tag) {
            stack.length = at;
            break;
          }
        }
      }
      continue;
    }
    const first = html[index + 1];
    if (first === undefined || !/[A-Za-z]/.test(first)) {
      appendText(current(), "<");
      index += 1;
      continue;
    }
    const parsed = parseOpenTag(html, index);
    if (parsed === undefined) {
      appendText(current(), "<");
      index += 1;
      continue;
    }
    index = parsed.end;
    if (Object.hasOwn(RAW_SKIP_ELEMENTS, parsed.tag)) {
      index = findRawEnd(html, index, parsed.tag).end;
      continue;
    }
    if (parsed.tag === "textarea") {
      const raw = findRawEnd(html, index, "textarea");
      const value = decodeEntities(html.slice(index, raw.contentEnd));
      const element: HtmlElement = {
        kind: "element",
        tag: "textarea",
        attributes: parsed.attributes,
        children: value.length > 0 ? [{ kind: "text", text: value }] : [],
      };
      current().children.push(element);
      index = raw.end;
      continue;
    }
    const element: HtmlElement = {
      kind: "element",
      tag: parsed.tag,
      attributes: parsed.attributes,
      children: [],
    };
    current().children.push(element);
    if (!parsed.selfClosing && !Object.hasOwn(VOID_ELEMENTS, parsed.tag)) stack.push(element);
  }
  return root;
}

function attribute(element: HtmlElement, name: string): string | undefined {
  return element.attributes.get(name);
}

function hasAttribute(element: HtmlElement, name: string): boolean {
  return element.attributes.has(name);
}

function collapseText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const TEXT_SKIP_TAGS: Readonly<Record<string, true>> = {
  button: true,
  head: true,
  iframe: true,
  link: true,
  meta: true,
  noscript: true,
  option: true,
  script: true,
  style: true,
  svg: true,
  template: true,
  title: true,
};

function collectNodeText(
  node: HtmlNode,
  parts: Array<string>,
  skipControls: boolean,
  includeImageAlt: boolean,
): void {
  if (node.kind === "text") {
    parts.push(node.text);
    return;
  }
  const tag = node.tag;
  if (Object.hasOwn(TEXT_SKIP_TAGS, tag)) return;
  if (tag === "select" || tag === "textarea") {
    if (skipControls) return;
  }
  if (tag === "input" && skipControls) return;
  if (tag === "br") {
    parts.push(" ");
    return;
  }
  if (tag === "img") {
    if (includeImageAlt) {
      const alt = attribute(node, "alt");
      if (alt !== undefined) parts.push(alt);
    }
    return;
  }
  if (Object.hasOwn(BLOCK_WALK_TAGS, tag)) parts.push(" ");
  for (const child of node.children) {
    collectNodeText(child, parts, skipControls, includeImageAlt);
  }
  if (Object.hasOwn(BLOCK_WALK_TAGS, tag)) parts.push(" ");
}

function collapsedElementText(
  element: HtmlElement,
  options: { readonly skipControls?: boolean; readonly includeImageAlt?: boolean } = {},
): string {
  const parts: Array<string> = [];
  collectNodeText(element, parts, options.skipControls ?? true, options.includeImageAlt ?? true);
  return collapseText(parts.join(""));
}

function rawNodeText(node: HtmlNode): string {
  if (node.kind === "text") return node.text;
  let out = "";
  for (const child of node.children) {
    if (child.kind === "element" && Object.hasOwn(TEXT_SKIP_TAGS, child.tag)) continue;
    out += rawNodeText(child);
  }
  return out;
}

function findFirstForm(node: HtmlNode): HtmlElement | undefined {
  if (node.kind !== "element") return undefined;
  if (node.tag === "form") return node;
  for (const child of node.children) {
    const found = findFirstForm(child);
    if (found !== undefined) return found;
  }
  return undefined;
}

function descendantsByTag(element: HtmlElement, tag: string): HtmlElement[] {
  const found: HtmlElement[] = [];
  const visit = (node: HtmlNode): void => {
    if (node.kind !== "element") return;
    if (node.tag === tag) found.push(node);
    for (const child of node.children) visit(child);
  };
  for (const child of element.children) visit(child);
  return found;
}

function collectLabelTargets(element: HtmlElement, targets: Map<string, HtmlElement>): void {
  const visit = (node: HtmlNode): void => {
    if (node.kind !== "element") return;
    if (node.tag === "label") {
      const target = attribute(node, "for");
      if (target !== undefined && target.length > 0 && !targets.has(target)) {
        targets.set(target, node);
      }
    }
    for (const child of node.children) visit(child);
  };
  for (const child of element.children) visit(child);
}

interface ChoiceOptionDef {
  readonly value: string;
  readonly label: string;
  readonly disabled: boolean;
}

interface ChoiceFieldDef {
  readonly kind: "choice";
  readonly name: string;
  readonly multi: boolean;
  readonly select: boolean;
  readonly label: string;
  readonly options: ChoiceOptionDef[];
  required: boolean;
  readonly caption: string;
  readonly sectionTitle: string;
}

interface TextFieldDef {
  readonly kind: "text";
  readonly name: string;
  readonly value: string;
  readonly required: boolean;
  readonly label: string;
  readonly caption: string;
  readonly sectionTitle: string;
}

type FormFieldDef = ChoiceFieldDef | TextFieldDef;

interface CardDef {
  readonly name: string;
  readonly question: string;
  readonly yes: string;
  readonly no: string;
}

interface FormState {
  sectionTitle: string;
  caption: string;
  inline: string;
  readonly labelFor: ReadonlyMap<string, HtmlElement>;
  readonly groups: Map<string, ChoiceFieldDef>;
  readonly fields: Array<FormFieldDef>;
  readonly hidden: Array<readonly [string, string]>;
  readonly cards: Array<CardDef>;
}

function nameLabel(name: string): string {
  return collapseText(name.replace(/[_-]+/g, " "));
}

function flushInline(state: FormState): void {
  const value = collapseText(state.inline);
  state.inline = "";
  if (value.length > 0) state.caption = value;
}

function detachedLabel(element: HtmlElement, state: FormState): string {
  const id = attribute(element, "id");
  if (id !== undefined && id.length > 0) {
    const label = state.labelFor.get(id);
    if (label !== undefined) {
      const target = collapsedElementText(label);
      if (target.length > 0) return target;
    }
  }
  const aria = attribute(element, "aria-label");
  if (aria !== undefined) {
    const value = collapseText(aria);
    if (value.length > 0) return value;
  }
  const title = attribute(element, "title");
  return title === undefined ? "" : collapseText(title);
}

function controlLabel(element: HtmlElement, wrapping: string, state: FormState): string {
  return wrapping.length > 0 ? wrapping : detachedLabel(element, state);
}

function collectFormControls(element: HtmlElement): HtmlElement[] {
  const controls: HtmlElement[] = [];
  const visit = (node: HtmlNode): void => {
    if (node.kind !== "element") return;
    if (node.tag === "label" || Object.hasOwn(SKIPPED_WALK_TAGS, node.tag)) return;
    if (Object.hasOwn(CONTROL_TAGS, node.tag)) {
      controls.push(node);
      return;
    }
    for (const child of node.children) visit(child);
  };
  for (const child of element.children) visit(child);
  return controls;
}

function addChoiceControl(
  element: HtmlElement,
  name: string,
  multi: boolean,
  wrapping: string,
  state: FormState,
): void {
  const type = multi ? "checkbox" : "radio";
  const rawValue = attribute(element, "value");
  const optionValue = rawValue ?? "on";
  const labelBase = controlLabel(element, wrapping, state);
  const optionLabel =
    labelBase.length > 0 ? labelBase : collapseText(rawValue ?? name) || nameLabel(name);
  const option: ChoiceOptionDef = {
    value: optionValue,
    label: optionLabel,
    disabled: hasAttribute(element, "disabled"),
  };
  const required = hasAttribute(element, "required");
  const key = `${type}\0${name}`;
  const existing = state.groups.get(key);
  if (existing !== undefined) {
    existing.options.push(option);
    existing.required ||= required;
    return;
  }
  const field: ChoiceFieldDef = {
    kind: "choice",
    name,
    multi,
    select: false,
    label: "",
    options: [option],
    required,
    caption: state.caption,
    sectionTitle: state.sectionTitle,
  };
  state.groups.set(key, field);
  state.fields.push(field);
  state.caption = "";
}

function addSelectControl(
  element: HtmlElement,
  name: string,
  wrapping: string,
  state: FormState,
): void {
  const label = controlLabel(element, wrapping, state);
  const options: ChoiceOptionDef[] = [];
  for (const option of descendantsByTag(element, "option")) {
    const optionText = collapseText(rawNodeText(option));
    const value = attribute(option, "value") ?? optionText;
    options.push({
      value,
      label: optionText.length > 0 ? optionText : value,
      disabled: hasAttribute(option, "disabled"),
    });
  }
  const field: ChoiceFieldDef = {
    kind: "choice",
    name,
    multi: hasAttribute(element, "multiple"),
    select: true,
    label,
    options,
    required: hasAttribute(element, "required"),
    caption: state.caption,
    sectionTitle: state.sectionTitle,
  };
  state.fields.push(field);
  state.caption = "";
}

function addTextControl(
  element: HtmlElement,
  name: string,
  value: string,
  wrapping: string,
  state: FormState,
): void {
  const field: TextFieldDef = {
    kind: "text",
    name,
    value,
    required: hasAttribute(element, "required"),
    label: controlLabel(element, wrapping, state),
    caption: state.caption,
    sectionTitle: state.sectionTitle,
  };
  state.fields.push(field);
  state.caption = "";
}

function addControl(element: HtmlElement, wrapping: string, state: FormState): void {
  const name = attribute(element, "name");
  if (name === undefined || name.length === 0) return;
  if (element.tag === "input") {
    const type = (attribute(element, "type") ?? "text").toLowerCase();
    if (type === "hidden") {
      state.hidden.push([name, attribute(element, "value") ?? ""]);
      return;
    }
    if (Object.hasOwn(IGNORED_INPUT_TYPES, type)) return;
    if (type === "radio" || type === "checkbox") {
      addChoiceControl(element, name, type === "checkbox", wrapping, state);
      return;
    }
    addTextControl(element, name, attribute(element, "value") ?? "", wrapping, state);
    return;
  }
  if (element.tag === "textarea") {
    addTextControl(element, name, rawNodeText(element).replace(/^\r?\n/, ""), wrapping, state);
    return;
  }
  if (element.tag === "select") {
    addSelectControl(element, name, wrapping, state);
  }
}

function cardTextBlock(element: HtmlElement): string | undefined {
  for (const child of element.children) {
    if (child.kind !== "element") continue;
    if (Object.hasOwn(CARD_TEXT_BLOCK_TAGS, child.tag)) {
      const value = collapsedElementText(child);
      if (value.length > 0) return value;
    }
    if (child.tag === "card" || child.tag === "booldeck" || child.tag === "img") continue;
    const nested = cardTextBlock(child);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function firstImageAlt(element: HtmlElement): string | undefined {
  for (const child of element.children) {
    if (child.kind !== "element") continue;
    if (child.tag === "img") {
      const alt = attribute(child, "alt");
      if (alt !== undefined) {
        const value = collapseText(alt);
        if (value.length > 0) return value;
      }
    }
    if (child.tag === "svg") {
      const aria = attribute(child, "aria-label");
      if (aria !== undefined) {
        const value = collapseText(aria);
        if (value.length > 0) return value;
      }
      const title = descendantsByTag(child, "title")[0];
      if (title !== undefined) {
        const value = collapseText(rawNodeText(title));
        if (value.length > 0) return value;
      }
    }
    const nested = firstImageAlt(child);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function cardQuestion(card: HtmlElement, fallback: string): string {
  const block = cardTextBlock(card);
  if (block !== undefined) return block;
  const alt = firstImageAlt(card);
  if (alt !== undefined) return alt;
  const direct = collapsedElementText(card);
  return direct.length > 0 ? direct : fallback;
}

function collectCards(deck: HtmlElement, cards: Array<CardDef>): void {
  const deckYes = collapseText(attribute(deck, "yes") ?? "") || "Yes";
  const deckNo = collapseText(attribute(deck, "no") ?? "") || "No";
  for (const card of descendantsByTag(deck, "card")) {
    const rawName = attribute(card, "name") ?? "";
    const name = collapseText(rawName);
    const yes = collapseText(attribute(card, "yes") ?? "") || deckYes;
    const no = collapseText(attribute(card, "no") ?? "") || deckNo;
    cards.push({ name: rawName, question: cardQuestion(card, name), yes, no });
  }
}

function walkNode(node: HtmlNode, state: FormState): void {
  if (node.kind === "text") {
    state.inline += node.text;
    return;
  }
  const tag = node.tag;
  if (Object.hasOwn(SKIPPED_WALK_TAGS, tag)) return;
  if (tag === "booldeck") {
    flushInline(state);
    collectCards(node, state.cards);
    return;
  }
  if (tag === "card") return;
  if (tag === "fieldset") {
    flushInline(state);
    const previousTitle = state.sectionTitle;
    const previousCaption = state.caption;
    const legend = node.children.find(
      (child): child is HtmlElement => child.kind === "element" && child.tag === "legend",
    );
    state.sectionTitle = legend === undefined ? "" : collapsedElementText(legend);
    state.caption = "";
    state.inline = "";
    for (const child of node.children) {
      if (legend !== undefined && child === legend) continue;
      walkNode(child, state);
    }
    flushInline(state);
    state.sectionTitle = previousTitle;
    state.caption = previousCaption;
    return;
  }
  if (tag === "label") {
    const controls = collectFormControls(node);
    if (controls.length > 0) {
      flushInline(state);
      const wrapping = collapsedElementText(node);
      for (const control of controls) addControl(control, wrapping, state);
      return;
    }
  }
  if (Object.hasOwn(CONTROL_TAGS, tag)) {
    flushInline(state);
    addControl(node, "", state);
    return;
  }
  if (tag === "br") {
    state.inline += " ";
    return;
  }
  if (tag === "hr") {
    flushInline(state);
    return;
  }
  if (Object.hasOwn(BLOCK_WALK_TAGS, tag)) {
    flushInline(state);
    for (const child of node.children) walkNode(child, state);
    flushInline(state);
    return;
  }
  for (const child of node.children) walkNode(child, state);
}

interface ParsedForm {
  readonly fields: ReadonlyArray<FormFieldDef>;
  readonly hidden: ReadonlyArray<readonly [string, string]>;
  readonly cards: ReadonlyArray<CardDef>;
}

function parseFormElement(form: HtmlElement): ParsedForm {
  const labelFor = new Map<string, HtmlElement>();
  collectLabelTargets(form, labelFor);
  const state: FormState = {
    sectionTitle: "",
    caption: "",
    inline: "",
    labelFor,
    groups: new Map(),
    fields: [],
    hidden: [],
    cards: [],
  };
  for (const child of form.children) walkNode(child, state);
  flushInline(state);
  return { fields: state.fields, hidden: state.hidden, cards: state.cards };
}

interface ChoiceFormPlan {
  readonly kind: "choice";
  readonly id: string;
  readonly name: string;
  readonly arrayShape: boolean;
  readonly other: boolean;
  readonly values: ReadonlyArray<string>;
  readonly disabledValues: ReadonlyArray<string>;
}

interface TextFormPlan {
  readonly kind: "text";
  readonly id: string;
  readonly name: string;
}

interface CardFormPlan {
  readonly kind: "card";
  readonly id: string;
  readonly name: string;
}

type FormQuestionPlan = ChoiceFormPlan | TextFormPlan | CardFormPlan;

function fieldQuestionText(field: FormFieldDef): string {
  const own = field.kind === "choice" && !field.select ? "" : collapseText(field.label);
  const caption = collapseText(field.caption);
  const section = collapseText(field.sectionTitle);
  const lone =
    field.kind === "choice" && !field.select && field.options.length === 1
      ? collapseText(field.options[0]?.label ?? "")
      : "";
  return own || caption || section || lone || nameLabel(field.name) || "Question";
}

function parseFormQuestions(parsed: ParsedForm):
  | {
      readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
      readonly plans: ReadonlyArray<FormQuestionPlan>;
      readonly hidden: ReadonlyArray<readonly [string, string]>;
    }
  | undefined {
  const questions: OrchestrationV2UserInputQuestion[] = [];
  const plans: FormQuestionPlan[] = [];
  const usedIds = new Set<string>();
  const claim = (rawName: string): string | undefined => {
    const id = rawName.trim();
    if (id.length === 0 || usedIds.has(id)) return undefined;
    usedIds.add(id);
    return id;
  };
  for (const field of parsed.fields) {
    const id = claim(field.name);
    if (id === undefined) return undefined;
    const questionText = fieldQuestionText(field);
    const section = collapseText(field.sectionTitle);
    const header = section.length > 0 && section !== questionText ? section : "Question";
    if (field.kind === "choice") {
      const other =
        !field.select &&
        field.options.length >= 2 &&
        !field.options.some((option) => /^other\b/i.test(collapseText(option.label)));
      const arrayShape = field.multi && field.options.length > 1;
      const seenValues = new Set<string>();
      const questionOptions: QuestionOption[] = [];
      const values: string[] = [];
      const disabledValues: string[] = [];
      let optionIndex = 0;
      for (const option of field.options) {
        if (option.disabled) {
          disabledValues.push(option.value);
          continue;
        }
        optionIndex += 1;
        if (seenValues.has(option.value)) continue;
        seenValues.add(option.value);
        const rawLabel = collapseText(option.label);
        const label =
          rawLabel.length > 0
            ? rawLabel
            : option.value.trim().length > 0
              ? option.value.trim()
              : `Option ${optionIndex}`;
        questionOptions.push({ label, description: label, value: option.value });
        values.push(option.value);
      }
      if (questionOptions.length === 0) continue;
      const disabledOnlyValues = disabledValues.filter((value) => !values.includes(value));
      questions.push({
        id,
        header,
        question: questionText,
        options: questionOptions,
        ...(arrayShape ? { multiSelect: true } : {}),
        allowCustomAnswer: other,
        required: field.required,
      });
      plans.push({
        kind: "choice",
        id,
        name: field.name,
        arrayShape,
        other,
        values,
        disabledValues: disabledOnlyValues,
      });
      continue;
    }
    questions.push({
      id,
      header,
      question: questionText,
      options: [],
      allowCustomAnswer: true,
      ...(field.value.length > 0 ? { initialAnswer: field.value } : {}),
      required: field.required,
    });
    plans.push({ kind: "text", id, name: field.name });
  }
  for (const card of parsed.cards) {
    const id = claim(card.name);
    if (id === undefined) return undefined;
    const questionText = collapseText(card.question) || nameLabel(card.name) || "Question";
    const yes = collapseText(card.yes) || "Yes";
    const no = collapseText(card.no) || "No";
    questions.push({
      id,
      header: "Question",
      question: questionText,
      options: [
        { label: yes, description: yes, value: "true" },
        { label: no, description: no, value: "false" },
      ],
      allowCustomAnswer: false,
      required: false,
    });
    plans.push({ kind: "card", id, name: card.name });
  }
  if (questions.length === 0) return undefined;
  const cardNames = new Set(plans.filter((plan) => plan.kind === "card").map((plan) => plan.name));
  const hidden = parsed.hidden.filter(([name]) => !cardNames.has(name));
  return { questions, plans, hidden };
}

type MappedAnswer =
  | { readonly status: "omit" }
  | { readonly status: "value"; readonly value: unknown }
  | { readonly status: "invalid" };

function mapChoiceAnswer(plan: ChoiceFormPlan, value: unknown): MappedAnswer {
  if (value === undefined) return { status: "omit" };
  if (plan.arrayShape) {
    if (Predicate.isString(value)) {
      if (!plan.other || plan.disabledValues.includes(value)) return { status: "invalid" };
      return value.trim().length === 0
        ? { status: "value", value: [] }
        : { status: "value", value: [value] };
    }
    const entries = stringList(value);
    if (entries === undefined) return { status: "invalid" };
    const selected: string[] = [];
    const seen = new Set<string>();
    let otherUsed = false;
    for (const entry of entries) {
      if (plan.disabledValues.includes(entry)) return { status: "invalid" };
      if (plan.values.includes(entry)) {
        if (seen.has(entry)) return { status: "invalid" };
        seen.add(entry);
        selected.push(entry);
      } else if (plan.other) {
        if (otherUsed) return { status: "invalid" };
        otherUsed = true;
        selected.push(entry);
      } else {
        return { status: "invalid" };
      }
    }
    return { status: "value", value: selected };
  }
  if (!Predicate.isString(value)) return { status: "invalid" };
  if (plan.disabledValues.includes(value)) return { status: "invalid" };
  if (plan.values.includes(value)) return { status: "value", value };
  if (!plan.other) return { status: "invalid" };
  return value.trim().length === 0 ? { status: "omit" } : { status: "value", value };
}

function mapFormAnswer(plan: FormQuestionPlan, value: unknown): MappedAnswer {
  if (plan.kind === "choice") return mapChoiceAnswer(plan, value);
  if (plan.kind === "card") {
    if (value === undefined) return { status: "omit" };
    if (value === "true") return { status: "value", value: true };
    if (value === "false") return { status: "value", value: false };
    return { status: "invalid" };
  }
  if (value === undefined) return { status: "value", value: "" };
  return Predicate.isString(value) ? { status: "value", value } : { status: "invalid" };
}

function parseForm(id: string, frame: Record<string, unknown>): OmpDialog | undefined {
  const html = text(frame["html"]);
  if (html === undefined || html.length === 0) return undefined;
  const form = findFirstForm(parseHtmlTree(html));
  if (form === undefined) return undefined;
  const converted = parseFormQuestions(parseFormElement(form));
  if (converted === undefined) return undefined;
  return {
    kind: "user-input",
    questions: converted.questions,
    respond: (input) => {
      if (isDismissal(input)) return cancelled(id);
      const answers = input.answers;
      if (!Predicate.isObject(answers)) return cancelled(id);
      const entries: Array<[string, unknown]> = [];
      for (const [name, value] of converted.hidden) entries.push([name, value]);
      for (const plan of converted.plans) {
        const mapped = mapFormAnswer(plan, ownAnswer(answers, plan.id));
        if (mapped.status === "invalid") return cancelled(id);
        if (mapped.status === "value") entries.push([plan.name, mapped.value]);
      }
      return response(id, { data: Object.fromEntries(entries) });
    },
  };
}

export function parseOmpDialog(frame: Record<string, unknown>): OmpDialog | undefined {
  const rawId = frame["id"];
  if (
    frame["type"] !== "extension_ui_request" ||
    !Predicate.isString(rawId) ||
    rawId.trim().length === 0
  ) {
    return undefined;
  }
  const method = text(frame["method"]);
  switch (method) {
    case "confirm":
      return parseConfirm(rawId, frame);
    case "select":
      return parseSelect(rawId, frame);
    case "input":
      return parseInput(rawId, frame);
    case "editor":
      return parseEditor(rawId, frame);
    case "ask":
      return parseAsk(rawId, frame);
    case "form":
      return parseForm(rawId, frame);
    default:
      return undefined;
  }
}
