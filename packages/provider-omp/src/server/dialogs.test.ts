import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterRuntimeRequestResponseInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { type OmpDialog, parseOmpDialog } from "./dialogs.ts";

const decodeQuestions = Schema.decodeUnknownSync(Schema.Array(OrchestrationV2UserInputQuestion));

function frame(
  id: string,
  method: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type: "extension_ui_request", id, method, ...fields };
}

function reply(
  dialog: OmpDialog,
  input: {
    readonly decision?: ProviderAdapterRuntimeRequestResponseInput["decision"];
    readonly answers?: Record<string, unknown>;
  },
): Record<string, unknown> {
  return dialog.respond({
    requestId: RuntimeRequestId.make("request-1"),
    ...(input.decision === undefined ? {} : { decision: input.decision }),
    ...(input.answers === undefined ? {} : { answers: input.answers }),
  });
}

function approvalOf(dialog: OmpDialog | undefined) {
  if (dialog === undefined || dialog.kind !== "approval") {
    throw new Error("expected an approval dialog");
  }
  return dialog;
}

function questionsOf(
  dialog: OmpDialog | undefined,
): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  if (dialog === undefined || dialog.kind !== "user-input") {
    throw new Error("expected a user input dialog");
  }
  const decoded = decodeQuestions([...dialog.questions]);
  expect(decoded).toEqual(dialog.questions);
  return decoded;
}

function expectCancelled(result: Record<string, unknown>, id: string): void {
  expect(result).toEqual({ type: "extension_ui_response", id, cancelled: true });
}

describe("parseOmpDialog frames", () => {
  const ignoredFrames: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    [
      "a non-request frame",
      { type: "response", id: "1", method: "select", title: "x", options: ["a"] },
    ],
    ["a missing id", { type: "extension_ui_request", method: "confirm", title: "x" }],
    ["a blank id", frame("   ", "confirm", { title: "x" })],
    ["a presentation update", frame("ui-1", "notify", { message: "hello" })],
    ["an unknown method", frame("ui-1", "teleport")],
  ];
  it.each(ignoredFrames)("ignores %s", (_name, value) => {
    expect(parseOmpDialog(value)).toBeUndefined();
  });
});

describe("parseOmpDialog approvals", () => {
  it("maps confirm frames and fails closed without a decision", () => {
    const dialog = approvalOf(
      parseOmpDialog(
        frame("ui-confirm", "confirm", {
          title: "Allow edit?",
          message: "Edit src/app.ts?",
        }),
      ),
    );
    expect(dialog.requestKind).toBe("file-change");
    expect(dialog.title).toBe("Allow edit?\n\nEdit src/app.ts?");
    expect(dialog.options).toEqual([
      { decision: "accept", label: "Approve" },
      { decision: "decline", label: "Deny" },
    ]);
    expect(reply(dialog, { decision: "accept" })).toEqual({
      type: "extension_ui_response",
      id: "ui-confirm",
      confirmed: true,
    });
    expect(reply(dialog, { decision: "acceptForSession" })).toEqual({
      type: "extension_ui_response",
      id: "ui-confirm",
      confirmed: true,
    });
    expect(reply(dialog, { decision: "decline" })).toEqual({
      type: "extension_ui_response",
      id: "ui-confirm",
      confirmed: false,
    });
    expectCancelled(reply(dialog, { decision: "cancel" }), "ui-confirm");
    expectCancelled(reply(dialog, {}), "ui-confirm");
    expectCancelled(reply(dialog, { answers: { "ui-confirm": "yes" } }), "ui-confirm");

    const bash = approvalOf(parseOmpDialog(frame("ui-bash", "confirm", { title: "Allow bash?" })));
    expect(bash.requestKind).toBe("command");
    expect(bash.title).toBe("Allow bash?");
  });

  it("maps OMP tool approval selects and selects only offered choices", () => {
    const dialog = approvalOf(
      parseOmpDialog(
        frame("ui-tool", "select", {
          approval: true,
          title: "Allow tool: bash\nCommand: rm -rf ./tmp",
          options: ["Approve", "Approve bash for this session", "Deny"],
          toolCallId: "call-1",
        }),
      ),
    );
    expect(dialog.requestKind).toBe("command");
    expect(dialog.title).toBe("Allow tool: bash\nCommand: rm -rf ./tmp");
    expect(dialog.options).toBeUndefined();
    expect(reply(dialog, { decision: "accept" })).toEqual({
      type: "extension_ui_response",
      id: "ui-tool",
      value: "Approve",
    });
    expect(reply(dialog, { decision: "acceptForSession" })).toEqual({
      type: "extension_ui_response",
      id: "ui-tool",
      value: "Approve bash for this session",
    });
    expect(reply(dialog, { decision: "acceptAlways" })).toEqual({
      type: "extension_ui_response",
      id: "ui-tool",
      value: "Approve bash for this session",
    });
    expect(reply(dialog, { decision: "decline" })).toEqual({
      type: "extension_ui_response",
      id: "ui-tool",
      value: "Deny",
    });
    expectCancelled(reply(dialog, { decision: "cancel" }), "ui-tool");
    expectCancelled(reply(dialog, {}), "ui-tool");
    expectCancelled(reply(dialog, { answers: { "ui-tool": "Approve" } }), "ui-tool");

    const edit = approvalOf(
      parseOmpDialog(
        frame("ui-edit", "select", {
          approval: true,
          title: "Allow tool: edit\nFile: src/app.ts",
          options: ["Approve", "Deny"],
        }),
      ),
    );
    expect(edit.requestKind).toBe("file-change");
    expect(edit.options).toEqual([
      { decision: "accept", label: "Approve" },
      { decision: "decline", label: "Deny" },
    ]);
    expect(reply(edit, { decision: "accept" })).toEqual({
      type: "extension_ui_response",
      id: "ui-edit",
      value: "Approve",
    });
  });

  it("maps cached approval grants without upgrading a once approval", () => {
    const dialog = approvalOf(
      parseOmpDialog(
        frame("ui-grant", "select", {
          approval: true,
          title: "Allow tool: write\nPath: src/app.ts",
          options: ["Approve File", "Always Approve File", "Approve Once", "Deny"],
        }),
      ),
    );
    expect(dialog.requestKind).toBe("file-change");
    expect(dialog.options).toEqual([
      { decision: "accept", label: "Approve Once" },
      { decision: "acceptForSession", label: "Approve File" },
      { decision: "acceptAlways", label: "Always Approve File" },
      { decision: "decline", label: "Deny" },
    ]);
    expect(reply(dialog, { decision: "accept" })).toEqual({
      type: "extension_ui_response",
      id: "ui-grant",
      value: "Approve Once",
    });
    expect(reply(dialog, { decision: "acceptForSession" })).toEqual({
      type: "extension_ui_response",
      id: "ui-grant",
      value: "Approve File",
    });
    expect(reply(dialog, { decision: "acceptAlways" })).toEqual({
      type: "extension_ui_response",
      id: "ui-grant",
      value: "Always Approve File",
    });
    expect(reply(dialog, { decision: "decline" })).toEqual({
      type: "extension_ui_response",
      id: "ui-grant",
      value: "Deny",
    });
  });

  it("maps plan approval selects and keeps non-approval outcomes as refine", () => {
    const dialog = approvalOf(
      parseOmpDialog(
        frame("ui-plan", "select", {
          approval: true,
          planFilePath: "/repo/PLAN.md",
          title: 'Approve plan "Ship it" and start implementation?\n\n# Plan',
          options: ["Approve and execute", "Refine plan"],
        }),
      ),
    );
    expect(dialog.requestKind).toBe("command");
    expect(dialog.title).toBe('Approve plan "Ship it" and start implementation?\n\n# Plan');
    expect(dialog.options).toEqual([
      { decision: "accept", label: "Approve and execute" },
      { decision: "decline", label: "Refine plan" },
    ]);
    expect(reply(dialog, { decision: "accept" })).toEqual({
      type: "extension_ui_response",
      id: "ui-plan",
      value: "Approve and execute",
    });
    expect(reply(dialog, { decision: "acceptAlways" })).toEqual({
      type: "extension_ui_response",
      id: "ui-plan",
      value: "Approve and execute",
    });
    expect(reply(dialog, { decision: "decline" })).toEqual({
      type: "extension_ui_response",
      id: "ui-plan",
      value: "Refine plan",
    });
    expectCancelled(reply(dialog, { decision: "cancel" }), "ui-plan");
    expectCancelled(reply(dialog, {}), "ui-plan");
  });

  it.each([
    ["custom yes/no choices", ["Yes", "No"]],
    ["no deny option", ["Approve", "Later"]],
    ["no approve option", ["Deny", "Later"]],
    ["unknown approval labels", ["Continue", "Cancel"]],
  ])("refuses an unrecognized approval select with %s", (_name, options) => {
    expect(
      parseOmpDialog(
        frame("ui-unknown", "select", {
          approval: true,
          title: "Deploy to staging?",
          options,
        }),
      ),
    ).toBeUndefined();
  });

  it("refuses a plan file path on a non-plan approval", () => {
    expect(
      parseOmpDialog(
        frame("ui-bad-plan", "select", {
          approval: true,
          planFilePath: "/repo/PLAN.md",
          title: "Allow tool: bash",
          options: ["Approve", "Deny"],
        }),
      ),
    ).toBeUndefined();
  });
});

describe("parseOmpDialog plain selects and text dialogs", () => {
  it("maps a plain select to one question and echoes the chosen option label", () => {
    const dialog = parseOmpDialog(
      frame("ui-select", "select", {
        title: "Action",
        options: ["Keep", "Deploy"],
        optionDetails: [{}, { description: " Push to production " }],
      }),
    );
    const questions = questionsOf(dialog);
    expect(questions).toEqual([
      {
        id: "ui-select",
        header: "Question",
        question: "Action",
        options: [
          { label: "Keep", description: "Keep", value: "Keep" },
          { label: "Deploy", description: "Push to production", value: "Deploy" },
        ],
        allowCustomAnswer: false,
        required: true,
      },
    ]);
    if (dialog === undefined) throw new Error("missing dialog");
    expect(reply(dialog, { answers: { "ui-select": "Deploy" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-select",
      value: "Deploy",
    });
    expectCancelled(reply(dialog, { answers: { "ui-select": "Other" } }), "ui-select");
    expectCancelled(reply(dialog, { answers: {} }), "ui-select");
    expectCancelled(reply(dialog, { decision: "cancel" }), "ui-select");
  });

  it("maps an empty select option without confusing it with no answer", () => {
    const dialog = parseOmpDialog(
      frame("ui-empty-option", "select", { title: "Action", options: [""] }),
    );
    const questions = questionsOf(dialog);
    expect(questions[0]?.options).toEqual([
      { label: "Empty value", description: "Empty value", value: "" },
    ]);
    if (dialog === undefined) throw new Error("missing dialog");
    expect(reply(dialog, { answers: { "ui-empty-option": "" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-empty-option",
      value: "",
    });
  });

  it.each([
    ["checkbox selects", { title: "Pick", options: ["a", "b"], selectionMarker: "checkbox" }],
    ["checked option state", { title: "Pick", options: ["a", "b"], checkedIndices: [0] }],
    ["a markable count", { title: "Pick", options: ["a", "b"], markableCount: 2 }],
    ["duplicate option labels", { title: "Pick", options: ["a", "a"] }],
    ["too few option details", { title: "Pick", options: ["a", "b"], optionDetails: [{}] }],
    ["non-string options", { title: "Pick", options: ["a", 2] }],
    ["empty options", { title: "Pick", options: [] }],
  ])("declines a select with %s", (_name, fields) => {
    expect(parseOmpDialog(frame("ui-bad-select", "select", fields))).toBeUndefined();
  });

  it("maps input and editor dialogs, allowing an empty submitted value", () => {
    const input = parseOmpDialog(
      frame("ui-input", "input", {
        title: "Branch name",
        placeholder: "feature/...",
        secret: false,
      }),
    );
    expect(questionsOf(input)).toEqual([
      {
        id: "ui-input",
        header: "Branch name",
        question: "feature/...",
        options: [],
        allowCustomAnswer: true,
        required: false,
      },
    ]);
    if (input === undefined) throw new Error("missing input dialog");
    expect(reply(input, { answers: { "ui-input": "feature/rpc" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-input",
      value: "feature/rpc",
    });
    expect(reply(input, { answers: { "ui-input": "" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-input",
      value: "",
    });
    expectCancelled(reply(input, { answers: {} }), "ui-input");
    expectCancelled(reply(input, { answers: { "ui-input": 7 } }), "ui-input");
    expectCancelled(reply(input, { decision: "cancel" }), "ui-input");

    const editor = parseOmpDialog(
      frame("ui-editor", "editor", { title: "Commit message", prefill: "fix: race" }),
    );
    expect(questionsOf(editor)).toEqual([
      {
        id: "ui-editor",
        header: "Question",
        question: "Commit message",
        options: [],
        allowCustomAnswer: true,
        initialAnswer: "fix: race",
        required: false,
      },
    ]);
    if (editor === undefined) throw new Error("missing editor dialog");
    expect(reply(editor, { answers: { "ui-editor": "fix: race\n\nbody" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-editor",
      value: "fix: race\n\nbody",
    });
    expect(reply(editor, { answers: { "ui-editor": "" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-editor",
      value: "",
    });
  });

  it("uses a blank-placeholder fallback and refuses secret input or malformed fields", () => {
    const plain = parseOmpDialog(frame("ui-plain-input", "input", { title: "API key" }));
    expect(questionsOf(plain)).toEqual([
      {
        id: "ui-plain-input",
        header: "Question",
        question: "API key",
        options: [],
        allowCustomAnswer: true,
        required: false,
      },
    ]);
    const editor = parseOmpDialog(frame("ui-empty-prefill", "editor", { title: "Notes" }));
    expect(questionsOf(editor)?.[0]?.initialAnswer).toBe("");

    expect(
      parseOmpDialog(frame("ui-secret", "input", { title: "API key", secret: true })),
    ).toBeUndefined();
    expect(
      parseOmpDialog(frame("ui-bad-secret", "input", { title: "API key", secret: "yes" })),
    ).toBeUndefined();
    expect(
      parseOmpDialog(frame("ui-bad-placeholder", "input", { title: "Key", placeholder: 3 })),
    ).toBeUndefined();
    expect(
      parseOmpDialog(frame("ui-bad-prefill", "editor", { title: "Key", prefill: 3 })),
    ).toBeUndefined();
  });
});

describe("parseOmpDialog ask questions", () => {
  const askFrame = () =>
    frame("ui-ask", "ask", {
      questions: [
        {
          id: "db",
          header: "Database",
          question: "Which database?",
          options: [{ label: "Postgres" }, { label: "SQLite", description: " Embedded " }],
          recommended: 1,
        },
        {
          id: "features",
          question: "Which features?",
          options: [
            { label: "Auth", preview: "auth preview" },
            { label: "Billing", description: "Charge cards" },
          ],
          multi: true,
        },
      ],
    });

  it("maps questions, options, descriptions, previews and multi-select", () => {
    const dialog = parseOmpDialog(askFrame());
    expect(questionsOf(dialog)).toEqual([
      {
        id: "db",
        header: "Database",
        question: "Which database?",
        options: [
          { label: "Postgres", description: "Postgres", value: "Postgres" },
          { label: "SQLite", description: "Embedded", value: "SQLite" },
        ],
        allowCustomAnswer: true,
      },
      {
        id: "features",
        header: "Question",
        question: "Which features?",
        options: [
          {
            label: "Auth",
            description: "Auth",
            value: "Auth",
            preview: "auth preview",
          },
          { label: "Billing", description: "Charge cards", value: "Billing" },
        ],
        allowCustomAnswer: true,
        multiSelect: true,
      },
    ]);
  });

  it("answers selected options, custom text and unanswered questions in order", () => {
    const dialog = parseOmpDialog(askFrame());
    if (dialog === undefined) throw new Error("missing ask dialog");
    expect(
      reply(dialog, {
        answers: {
          db: "SQLite",
          features: ["Billing", "Auth"],
        },
      }),
    ).toEqual({
      type: "extension_ui_response",
      id: "ui-ask",
      answers: [
        { id: "db", selectedOptions: ["SQLite"] },
        { id: "features", selectedOptions: ["Billing", "Auth"] },
      ],
    });
    expect(
      reply(dialog, {
        answers: {
          db: "  DuckDB  ",
          features: "  Export  ",
        },
      }),
    ).toEqual({
      type: "extension_ui_response",
      id: "ui-ask",
      answers: [
        { id: "db", selectedOptions: [], customInput: "DuckDB" },
        { id: "features", selectedOptions: [], customInput: "Export" },
      ],
    });
    expect(reply(dialog, { answers: {} })).toEqual({
      type: "extension_ui_response",
      id: "ui-ask",
      answers: [
        { id: "db", selectedOptions: [] },
        { id: "features", selectedOptions: [] },
      ],
    });
  });

  it.each([
    ["a duplicate option", { db: "Postgres", features: ["Auth", "Auth"] }],
    ["an array for a single-select", { db: ["Postgres"], features: ["Auth"] }],
    ["a non-string answer", { db: 4, features: ["Auth"] }],
    ["a non-array multi-select answer", { db: "Postgres", features: 4 }],
    ["an option plus junk on multi-select", { db: "Postgres", features: ["Auth", 4] }],
  ])("cancels the whole answer for %s", (_name, answers) => {
    const dialog = parseOmpDialog(askFrame());
    if (dialog === undefined) throw new Error("missing ask dialog");
    expectCancelled(reply(dialog, { answers }), "ui-ask");
  });

  it("cancels on dismissal and rejects malformed ask frames", () => {
    const dialog = parseOmpDialog(askFrame());
    if (dialog === undefined) throw new Error("missing ask dialog");
    expectCancelled(reply(dialog, { decision: "cancel" }), "ui-ask");
    expectCancelled(reply(dialog, {}), "ui-ask");

    const badFrames: Array<Record<string, unknown>> = [
      { questions: [] },
      { questions: "nope" },
      { questions: [{ id: "q", question: "Q", options: "nope" }] },
      { questions: [{ id: "q", question: "Q", options: [{ label: 4 }] }] },
      { questions: [{ id: "q", question: "Q", options: [{ label: "A" }, { label: "A" }] }] },
      { questions: [{ id: "", question: "Q", options: [] }] },
      { questions: [{ id: "q", options: [] }] },
      { questions: [{ id: "q", question: "Q", options: [], multi: "yes" }] },
      {
        questions: [
          { id: "q", question: "One", options: [] },
          { id: "q", question: "Two", options: [] },
        ],
      },
    ];
    for (const fields of badFrames) {
      expect(parseOmpDialog(frame("ui-bad-ask", "ask", fields))).toBeUndefined();
    }
  });

  it("falls back for blank headers, questions and option labels", () => {
    const dialog = parseOmpDialog(
      frame("ui-sparse-ask", "ask", {
        questions: [{ id: "q", header: "  ", question: "  ", options: [{ label: "" }] }],
      }),
    );
    expect(questionsOf(dialog)).toEqual([
      {
        id: "q",
        header: "Question",
        question: "Question",
        options: [{ label: "Option 1", description: "Option 1", value: "" }],
        allowCustomAnswer: true,
      },
    ]);
    if (dialog === undefined) throw new Error("missing ask dialog");
    expect(reply(dialog, { answers: { q: "" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-sparse-ask",
      answers: [{ id: "q", selectedOptions: [""] }],
    });
  });
});

const DEPLOY_FORM = `<form>
  <p>Which target?</p>
  <label><input type="radio" name="target" value="prod" checked> Production</label>
  <label><input type="radio" name="target" value="canary"> Canary</label>
  <label><input type="radio" name="target" value="legacy" disabled> Legacy</label>
  <p>Which checks?</p>
  <label><input type="checkbox" name="checks" value="lint"> Lint</label>
  <label><input type="checkbox" name="checks" value="smoke"> Smoke</label>
  <label><input type="checkbox" name="checks" value="e2e" disabled> End-to-end</label>
  <label>Replicas <input type="number" name="replicas" value="2" min="1"></label>
  <label>Owner <input type="text" name="owner"></label>
  <input type="hidden" name="release" value="r7">
</form>`;

describe("parseOmpDialog HTML forms", () => {
  it("maps radio, checkbox, number, text and hidden controls", () => {
    const dialog = parseOmpDialog(frame("ui-form", "form", { html: DEPLOY_FORM }));
    expect(questionsOf(dialog)).toEqual([
      {
        id: "target",
        header: "Question",
        question: "Which target?",
        options: [
          { label: "Production", description: "Production", value: "prod" },
          { label: "Canary", description: "Canary", value: "canary" },
        ],
        allowCustomAnswer: true,
        required: false,
      },
      {
        id: "checks",
        header: "Question",
        question: "Which checks?",
        options: [
          { label: "Lint", description: "Lint", value: "lint" },
          { label: "Smoke", description: "Smoke", value: "smoke" },
        ],
        multiSelect: true,
        allowCustomAnswer: true,
        required: false,
      },
      {
        id: "replicas",
        header: "Question",
        question: "Replicas",
        options: [],
        allowCustomAnswer: true,
        initialAnswer: "2",
        required: false,
      },
      {
        id: "owner",
        header: "Question",
        question: "Owner",
        options: [],
        allowCustomAnswer: true,
        required: false,
      },
    ]);
    if (dialog === undefined) throw new Error("missing form dialog");
    expect(
      reply(dialog, {
        answers: {
          target: "staging",
          checks: ["smoke", "Rollback"],
          replicas: "3",
          owner: "ops",
          release: "tampered",
        },
      }),
    ).toEqual({
      type: "extension_ui_response",
      id: "ui-form",
      data: {
        release: "r7",
        target: "staging",
        checks: ["smoke", "Rollback"],
        replicas: "3",
        owner: "ops",
      },
    });
    expect(reply(dialog, { answers: { checks: [] } })).toEqual({
      type: "extension_ui_response",
      id: "ui-form",
      data: { release: "r7", checks: [], replicas: "", owner: "" },
    });
  });

  it.each([
    ["a disabled radio value", { target: "legacy" }],
    ["an array for a radio group", { target: ["prod"] }],
    ["two custom checkbox answers", { checks: ["One", "Two"] }],
    ["a disabled checkbox value", { checks: ["e2e"] }],
    ["a numeric owner answer", { owner: 7 }],
  ])("cancels the form for %s", (_name, answers) => {
    const dialog = parseOmpDialog(frame("ui-bad-form", "form", { html: DEPLOY_FORM }));
    if (dialog === undefined) throw new Error("missing form dialog");
    expectCancelled(reply(dialog, { answers }), "ui-bad-form");
  });

  it("maps select, lone checkbox, textarea, labels and hidden fields in a fieldset", () => {
    const html = `<form>
      <script>document.write('<input name="evil">')</script>
      <fieldset>
        <legend>Deploy &amp; ship</legend>
        <p>Choose a target</p>
        <label>Environment
          <select name="env" required>
            <option value="staging"> Staging </option>
            <option value="prod" selected>Production</option>
            <option value="" disabled>Choose</option>
          </select>
        </label>
        <label><input type="checkbox" name="confirm" value="yes" required> I confirm</label>
        <label for="notes">Release notes</label>
        <textarea id="notes" name="notes" required>
line one &amp; two</textarea>
        <input type="hidden" name="__proto__" value="kept">
      </fieldset>
    </form>`;
    const dialog = parseOmpDialog(frame("ui-rich-form", "form", { html }));
    expect(questionsOf(dialog)).toEqual([
      {
        id: "env",
        header: "Deploy & ship",
        question: "Environment",
        options: [
          { label: "Staging", description: "Staging", value: "staging" },
          { label: "Production", description: "Production", value: "prod" },
        ],
        allowCustomAnswer: false,
        required: true,
      },
      {
        id: "confirm",
        header: "Question",
        question: "Deploy & ship",
        options: [{ label: "I confirm", description: "I confirm", value: "yes" }],
        allowCustomAnswer: false,
        required: true,
      },
      {
        id: "notes",
        header: "Deploy & ship",
        question: "Release notes",
        options: [],
        allowCustomAnswer: true,
        initialAnswer: "line one & two",
        required: true,
      },
    ]);
    if (dialog === undefined) throw new Error("missing form dialog");
    const result = reply(dialog, {
      answers: { env: "prod", confirm: "yes", notes: "line one & two" },
    });
    expect(result).toEqual({
      type: "extension_ui_response",
      id: "ui-rich-form",
      data: Object.fromEntries([
        ["__proto__", "kept"],
        ["env", "prod"],
        ["confirm", "yes"],
        ["notes", "line one & two"],
      ]),
    });
    const data = result["data"];
    expect(Predicate.isObject(data)).toBe(true);
    if (Predicate.isObject(data)) {
      expect(Object.hasOwn(data, "__proto__")).toBe(true);
    }
    expectCancelled(reply(dialog, { answers: { env: "other" } }), "ui-rich-form");
    expectCancelled(reply(dialog, { answers: { env: "" } }), "ui-rich-form");
    expectCancelled(reply(dialog, { decision: "cancel" }), "ui-rich-form");
  });

  it("accepts a value that is both enabled and disabled, and rejects a disabled-only value", () => {
    const dialog = parseOmpDialog(
      frame("ui-duplicate-option", "form", {
        html: `<form>
          <p>Pick a tier</p>
          <label><input type="radio" name="tier" value="basic" disabled> Basic (sold out)</label>
          <label><input type="radio" name="tier" value="basic"> Basic</label>
          <label><input type="radio" name="tier" value="pro"> Pro</label>
          <label><input type="radio" name="tier" value="legacy" disabled> Legacy</label>
        </form>`,
      }),
    );
    if (dialog === undefined) throw new Error("missing form dialog");
    expect(reply(dialog, { answers: { tier: "basic" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-duplicate-option",
      data: { tier: "basic" },
    });
    expectCancelled(reply(dialog, { answers: { tier: "legacy" } }), "ui-duplicate-option");
  });

  it("maps select multiple and checkbox groups with Other semantics", () => {
    const multiSelect = parseOmpDialog(
      frame("ui-multi-select", "form", {
        html: `<form><label>Tools <select name="tools" multiple>
          <option value="a">A</option><option value="b">B</option>
        </select></label></form>`,
      }),
    );
    expect(questionsOf(multiSelect)?.[0]).toEqual({
      id: "tools",
      header: "Question",
      question: "Tools",
      options: [
        { label: "A", description: "A", value: "a" },
        { label: "B", description: "B", value: "b" },
      ],
      multiSelect: true,
      allowCustomAnswer: false,
      required: false,
    });
    if (multiSelect === undefined) throw new Error("missing form dialog");
    expect(reply(multiSelect, { answers: { tools: ["b"] } })).toEqual({
      type: "extension_ui_response",
      id: "ui-multi-select",
      data: { tools: ["b"] },
    });
    expectCancelled(reply(multiSelect, { answers: { tools: "b" } }), "ui-multi-select");

    const checkbox = parseOmpDialog(
      frame("ui-checks", "form", {
        html: `<form>
          <p>Pick checks</p>
          <label><input type="checkbox" name="checks" value="lint"> Lint</label>
          <label><input type="checkbox" name="checks" value="smoke"> Smoke</label>
        </form>`,
      }),
    );
    if (checkbox === undefined) throw new Error("missing form dialog");
    expect(reply(checkbox, { answers: { checks: ["lint", "Rollback"] } })).toEqual({
      type: "extension_ui_response",
      id: "ui-checks",
      data: { checks: ["lint", "Rollback"] },
    });
    expect(reply(checkbox, { answers: { checks: "Rollback" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-checks",
      data: { checks: ["Rollback"] },
    });
    expectCancelled(reply(checkbox, { answers: { checks: ["A", "B"] } }), "ui-checks");

    const explicitOther = parseOmpDialog(
      frame("ui-explicit-other", "form", {
        html: `<form>
          <p>Pick one</p>
          <label><input type="radio" name="pick" value="a"> A</label>
          <label><input type="radio" name="pick" value="other"> Other</label>
        </form>`,
      }),
    );
    expect(questionsOf(explicitOther)?.[0]?.allowCustomAnswer).toBe(false);
    if (explicitOther === undefined) throw new Error("missing form dialog");
    expectCancelled(reply(explicitOther, { answers: { pick: "custom" } }), "ui-explicit-other");
  });

  it("maps booldeck cards to boolean answers", () => {
    const html = `<form>
      <p>Which findings should I fix?</p>
      <booldeck yes="Fix" no="Ignore">
        <card name="n_plus_one"><p>N+1 queries in /orders</p><p>Extra context</p></card>
        <card name="stale_badge"><img src="shots/badge.png" alt="Badge"><p>Badge count lags after logout</p></card>
      </booldeck>
    </form>`;
    const dialog = parseOmpDialog(frame("ui-deck", "form", { html }));
    expect(questionsOf(dialog)).toEqual([
      {
        id: "n_plus_one",
        header: "Question",
        question: "N+1 queries in /orders",
        options: [
          { label: "Fix", description: "Fix", value: "true" },
          { label: "Ignore", description: "Ignore", value: "false" },
        ],
        allowCustomAnswer: false,
        required: false,
      },
      {
        id: "stale_badge",
        header: "Question",
        question: "Badge count lags after logout",
        options: [
          { label: "Fix", description: "Fix", value: "true" },
          { label: "Ignore", description: "Ignore", value: "false" },
        ],
        allowCustomAnswer: false,
        required: false,
      },
    ]);
    if (dialog === undefined) throw new Error("missing form dialog");
    expect(reply(dialog, { answers: { n_plus_one: "true", stale_badge: "false" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-deck",
      data: { n_plus_one: true, stale_badge: false },
    });
    expect(reply(dialog, { answers: { stale_badge: "false" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-deck",
      data: { stale_badge: false },
    });
    expectCancelled(reply(dialog, { answers: { n_plus_one: "yes" } }), "ui-deck");
  });

  it("handles HTML syntax variants and malformed markup without crashing", () => {
    const upper = parseOmpDialog(
      frame("ui-upper", "form", {
        html: `<FORM><LABEL>Name <INPUT NAME="user" VALUE='a &lt; b'></LABEL></FORM>`,
      }),
    );
    expect(questionsOf(upper)?.[0]).toEqual({
      id: "user",
      header: "Question",
      question: "Name",
      options: [],
      allowCustomAnswer: true,
      initialAnswer: "a < b",
      required: false,
    });
    if (upper === undefined) throw new Error("missing form dialog");
    expect(reply(upper, { answers: { user: "a < b" } })).toEqual({
      type: "extension_ui_response",
      id: "ui-upper",
      data: { user: "a < b" },
    });

    const unclosed = parseOmpDialog(
      frame("ui-unclosed", "form", {
        html: `<form><label>Name <input name="user">`,
      }),
    );
    expect(questionsOf(unclosed)?.[0]?.question).toBe("Name");

    const caption = parseOmpDialog(
      frame("ui-caption", "form", {
        html: `<form><p>Owner name</p><input name="owner"></form>`,
      }),
    );
    expect(questionsOf(caption)?.[0]?.question).toBe("Owner name");
  });

  it.each([
    ["missing html", {}],
    ["a non-form document", { html: "<div><input name='x'></div>" }],
    ["an empty form", { html: "<form></form>" }],
    ["hidden inputs only", { html: "<form><input type='hidden' name='x' value='1'></form>" }],
    ["a file input only", { html: "<form><input type='file' name='upload'></form>" }],
    [
      "conflicting controls with one name",
      {
        html: `<form><label><input type="text" name="pick"></label>
          <label><input type="checkbox" name="pick" value="a"></label></form>`,
      },
    ],
    [
      "duplicate text controls with one name",
      {
        html: `<form><label>A <input name="x"></label><label>B <input name="x"></label></form>`,
      },
    ],
    ["a blank control name", { html: `<form><input name="  "></form>` }],
    [
      "only disabled choices",
      {
        html: `<form><label><input type="radio" name="x" value="a" disabled> A</label></form>`,
      },
    ],
    [
      "an unnamed booldeck card",
      { html: `<form><booldeck><card><p>Fix it?</p></card></booldeck></form>` },
    ],
    [
      "duplicate card names",
      {
        html: `<form><booldeck><card name="a"><p>One</p></card>
          <card name="a"><p>Two</p></card></booldeck></form>`,
      },
    ],
    [
      "a card colliding with a field name",
      {
        html: `<form><label>Pick <input name="x"></label>
          <booldeck><card name="x"><p>Fix it?</p></card></booldeck></form>`,
      },
    ],
  ])("returns undefined for %s", (_name, fields) => {
    expect(parseOmpDialog(frame("ui-invalid-form", "form", fields))).toBeUndefined();
  });
});
