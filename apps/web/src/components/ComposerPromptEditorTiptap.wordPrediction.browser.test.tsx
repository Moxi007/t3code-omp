import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { act, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
  type ComposerWordPrediction,
} from "./ComposerPromptEditorTiptap";

function Composer({
  initialValue = "",
  prediction,
}: {
  initialValue?: string;
  prediction: ComposerWordPrediction;
}) {
  const [prompt, setPrompt] = useState({ value: initialValue, cursor: initialValue.length });
  return (
    <ComposerPromptEditor
      editorRef={createRef<ComposerPromptEditorHandle>()}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled={false}
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder=""
      wordPrediction={prediction}
      onChange={(...args: Parameters<ComposerPromptEditorProps["onChange"]>) => {
        setPrompt({ value: args[0], cursor: args[1] });
      }}
      onPaste={() => {}}
    />
  );
}

function editorIn(container: HTMLElement) {
  const element = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  return element.editor;
}

function bridge(
  prediction: Omit<ComposerWordPrediction, "key"> & { readonly key?: string },
): ComposerWordPrediction {
  return {
    key: prediction.key ?? "env:thread-a:omp-a",
    predict: prediction.predict,
    feedback: prediction.feedback,
  };
}

async function mountPrediction(
  prediction: Omit<ComposerWordPrediction, "key"> & { readonly key?: string },
  initialValue = "",
) {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(<Composer initialValue={initialValue} prediction={bridge(prediction)} />),
  );
  const editor = editorIn(screen.container);
  const environment = stack.move();
  return Object.assign(screen, {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    editor,
  });
}

function ghostText(container: HTMLElement): string | null {
  return (
    container.querySelector<HTMLElement>("[data-composer-word-prediction]")?.textContent ?? null
  );
}

it("shows predicted suffix as ghost text and accepts it with Tab, reporting acceptance", async () => {
  const predict = vi.fn(async ({ text }: { text: string; cursor: number }) =>
    text === "hel" ? "lo" : null,
  );
  const feedback = vi.fn();
  await using screen = await mountPrediction({ predict, feedback });
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));

  await userEvent.keyboard("hel");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("lo"));
  // Ghost text is a decoration, never draft content.
  expect(serializeEditorDoc(editor.state.doc).value).toBe("hel");
  expect(predict).toHaveBeenLastCalledWith({ text: "hel", cursor: 3 });
  const ghost = screen.container.querySelector<HTMLElement>("[data-composer-word-prediction]");
  expect(ghost?.getAttribute("aria-hidden")).toBe("true");
  expect(ghost?.className).toContain("text-muted-foreground");

  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe("hello"));
  expect(ghostText(screen.container)).toBeNull();
  expect(feedback).toHaveBeenCalledWith({
    text: "hel",
    cursor: 3,
    suggestion: "lo",
    accepted: true,
  });
});

it("ignores a late prediction that no longer matches the newest draft", async () => {
  const resolvers: Array<(suffix: string | null) => void> = [];
  const predict = vi.fn(() => {
    const { promise, resolve } = Promise.withResolvers<string | null>();
    resolvers.push(resolve);
    return promise;
  });
  const feedback = vi.fn();
  await using screen = await mountPrediction({ predict, feedback });
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));

  await userEvent.keyboard("a");
  await vi.waitFor(() => expect(resolvers).toHaveLength(1));
  await userEvent.keyboard("b");
  await vi.waitFor(() => expect(resolvers).toHaveLength(2));
  await act(async () => {
    resolvers[0]?.("OLD");
  });
  expect(ghostText(screen.container)).toBeNull();
  await act(async () => {
    resolvers[1]?.("NEW");
  });
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("NEW"));
  expect(serializeEditorDoc(editor.state.doc).value).toBe("ab");
});

it("debounces rapid typing into a single prediction request", async () => {
  const predict = vi.fn(async ({ text }: { text: string; cursor: number }) =>
    text === "abcd" ? "ef" : null,
  );
  const feedback = vi.fn();
  await using screen = await mountPrediction({ predict, feedback });
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));

  await userEvent.keyboard("abcd");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("ef"));
  expect(predict).toHaveBeenCalledTimes(1);
  expect(predict).toHaveBeenCalledWith({ text: "abcd", cursor: 4 });
});

it("clears ghost text on Escape, reports decline, and stops propagation", async () => {
  const predict = vi.fn(async ({ text }: { text: string; cursor: number }) =>
    text === "hel" ? "lo" : null,
  );
  const feedback = vi.fn();
  await using screen = await mountPrediction({ predict, feedback });
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));

  await userEvent.keyboard("hel");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("lo"));

  const onOuterKeyDown = vi.fn();
  screen.container.addEventListener("keydown", onOuterKeyDown);
  try {
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(ghostText(screen.container)).toBeNull());
    expect(feedback).toHaveBeenCalledWith({
      text: "hel",
      cursor: 3,
      suggestion: "lo",
      accepted: false,
    });
    expect(onOuterKeyDown).not.toHaveBeenCalled();
  } finally {
    screen.container.removeEventListener("keydown", onOuterKeyDown);
  }
});

it("clears stale suggestion when caret moves away and does not insert it after moving back", async () => {
  const predict = vi.fn(async ({ text }: { text: string; cursor: number }) =>
    text === "hel" ? "lo" : null,
  );
  const feedback = vi.fn();
  await using screen = await mountPrediction({ predict, feedback });
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));

  await userEvent.keyboard("hel");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("lo"));

  await userEvent.keyboard("{ArrowLeft}");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBeNull());
  expect(feedback).toHaveBeenCalledWith({
    text: "hel",
    cursor: 3,
    suggestion: "lo",
    accepted: false,
  });

  await userEvent.keyboard("{ArrowRight}");
  await userEvent.keyboard("{Tab}");
  expect(serializeEditorDoc(editor.state.doc).value).toBe("hel");
  expect(feedback).not.toHaveBeenCalledWith(expect.objectContaining({ accepted: true }));
});

it("declines a suggestion when typing past it and when IME composition starts", async () => {
  const predict = vi.fn(async ({ text }: { text: string; cursor: number }) =>
    text === "hel" ? "lo" : null,
  );
  const feedback = vi.fn();
  await using screen = await mountPrediction({ predict, feedback });
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));

  await userEvent.keyboard("hel");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("lo"));
  await userEvent.keyboard("x");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBeNull());
  expect(feedback).toHaveBeenCalledWith({
    text: "hel",
    cursor: 3,
    suggestion: "lo",
    accepted: false,
  });

  await userEvent.keyboard("{Backspace}");
  await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe("hel"));
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("lo"));
  await act(async () => {
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
  });
  expect(ghostText(screen.container)).toBeNull();
  expect(feedback).toHaveBeenLastCalledWith({
    text: "hel",
    cursor: 3,
    suggestion: "lo",
    accepted: false,
  });
});

it("does not accept a prediction on an IME-composing Tab", async () => {
  const predict = vi.fn(async ({ text }: { text: string; cursor: number }) =>
    text === "hel" ? "lo" : null,
  );
  const feedback = vi.fn();
  await using screen = await mountPrediction({ predict, feedback });
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));

  await userEvent.keyboard("hel");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("lo"));
  await act(async () => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        code: "Tab",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("hel");
  expect(ghostText(screen.container)).toBe("lo");
  expect(feedback).not.toHaveBeenCalledWith(expect.objectContaining({ accepted: true }));
});

it("clears ghost text and reports to the originating target when the OMP target changes", async () => {
  const feedbackA = vi.fn();
  const feedbackB = vi.fn();
  const predictA = vi.fn(async ({ text }: { text: string; cursor: number }) =>
    text === "hel" ? "lo" : null,
  );
  const predictB = vi.fn(async () => null);
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <Composer
        initialValue=""
        prediction={bridge({ key: "env:thread-a:omp-a", predict: predictA, feedback: feedbackA })}
      />,
    ),
  );
  const editor = editorIn(screen.container);
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  await userEvent.keyboard("hel");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("lo"));

  await screen.rerender(
    <Composer
      initialValue=""
      prediction={bridge({ key: "env:thread-a:omp-b", predict: predictB, feedback: feedbackB })}
    />,
  );
  await vi.waitFor(() => expect(ghostText(screen.container)).toBeNull());
  expect(feedbackA).toHaveBeenCalledWith({
    text: "hel",
    cursor: 3,
    suggestion: "lo",
    accepted: false,
  });
  expect(feedbackB).not.toHaveBeenCalled();
  await userEvent.keyboard("{Tab}");
  expect(serializeEditorDoc(editor.state.doc).value).toBe("hel");
  expect(feedbackB).not.toHaveBeenCalled();
});

it("ignores a late prediction from the previous OMP target", async () => {
  const resolvers: Array<(suffix: string | null) => void> = [];
  const predictA = vi.fn(() => {
    const { promise, resolve } = Promise.withResolvers<string | null>();
    resolvers.push(resolve);
    return promise;
  });
  const feedbackA = vi.fn();
  const predictB = vi.fn(async ({ text }: { text: string; cursor: number }) =>
    text === "helx" ? "!" : null,
  );
  const feedbackB = vi.fn();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <Composer
        initialValue=""
        prediction={bridge({ key: "env:thread-a:omp-a", predict: predictA, feedback: feedbackA })}
      />,
    ),
  );
  const editor = editorIn(screen.container);
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  await userEvent.keyboard("hel");
  await vi.waitFor(() => expect(resolvers.length).toBeGreaterThan(0));

  await screen.rerender(
    <Composer
      initialValue=""
      prediction={bridge({ key: "env:thread-a:omp-b", predict: predictB, feedback: feedbackB })}
    />,
  );
  await act(async () => {
    for (const resolve of resolvers) resolve("lo");
  });
  await vi.waitFor(() => expect(ghostText(screen.container)).toBeNull());
  expect(feedbackA).not.toHaveBeenCalledWith(expect.objectContaining({ accepted: true }));

  await userEvent.keyboard("x");
  await vi.waitFor(() => expect(ghostText(screen.container)).toBe("!"));
  expect(ghostText(screen.container)).toBe("!");
});
