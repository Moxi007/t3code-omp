import type { OrchestrationV2OmpLoop } from "@t3tools/contracts/orchestrationV2";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import { ComposerLoopPanel, type ComposerLoopPanelProps } from "./ComposerLoopPanel";

function panel(overrides: Partial<ComposerLoopPanelProps> = {}) {
  return (
    <ComposerLoopPanel
      loop={null}
      getPrompt={() => ""}
      onSendCommand={() => true}
      onStop={() => {}}
      {...overrides}
    />
  );
}

it("stays collapsed by default and opens the loop form from its compact button", async () => {
  const onRefresh = vi.fn();
  await using screen = await render(panel({ onRefresh }), { router: false });
  expect(screen.getByLabelText("Limit").query()).toBeNull();
  expect(screen.getByRole("button", { name: "Start loop" }).query()).toBeNull();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Off");

  await userEvent.click(screen.getByRole("button", { name: "Loop" }));
  expect(onRefresh).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByLabelText("Limit")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start loop" })).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Loop" }));
  expect(screen.getByLabelText("Limit").query()).toBeNull();
});

it("builds and sends a real /loop command with the count, condition, and composer prompt", async () => {
  const onSendCommand = vi.fn(() => true);
  await using screen = await render(panel({ getPrompt: () => "fix the tests", onSendCommand }), {
    router: false,
  });

  await userEvent.click(screen.getByRole("button", { name: "Loop" }));
  await userEvent.type(screen.getByLabelText("Limit"), "3");
  await userEvent.type(screen.getByLabelText("Condition command"), "bun test");
  await userEvent.click(screen.getByRole("button", { name: "Start loop" }));

  await vi.waitFor(() =>
    expect(onSendCommand).toHaveBeenCalledWith("/loop 3 --until 'bun test' fix the tests"),
  );
});

it("supports duration limits and explains the --until / --while meanings", async () => {
  const onSendCommand = vi.fn(() => true);
  await using screen = await render(panel({ getPrompt: () => "iterate", onSendCommand }), {
    router: false,
  });
  await userEvent.click(screen.getByRole("button", { name: "Loop" }));
  const mode = screen.getByRole("combobox", { name: "Condition" });
  expect(
    [...mode.element().querySelectorAll("option")].map((option) => option.textContent),
  ).toEqual(["until it succeeds (retry on failure)", "while it succeeds (stop on failure)"]);
  await userEvent.type(screen.getByLabelText("Limit"), "10m");
  await userEvent.click(screen.getByRole("button", { name: "Start loop" }));
  await vi.waitFor(() => expect(onSendCommand).toHaveBeenCalledWith("/loop 10m iterate"));
});

it("rejects an invalid limit or prompt OMP would misread before sending", async () => {
  const onSendCommand = vi.fn(() => true);
  await using screen = await render(panel({ getPrompt: () => "--until rm -rf", onSendCommand }), {
    router: false,
  });
  await userEvent.click(screen.getByRole("button", { name: "Loop" }));
  await userEvent.type(screen.getByLabelText("Limit"), "0");
  await userEvent.click(screen.getByRole("button", { name: "Start loop" }));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Enter a whole number above 0 or a duration like 30m, 10m, or 1h30m.");
  expect(onSendCommand).not.toHaveBeenCalled();

  await userEvent.fill(screen.getByLabelText("Limit"), "5");
  await userEvent.click(screen.getByRole("button", { name: "Start loop" }));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent(
      'The message cannot start with "--" because OMP would read it as a loop flag.',
    );
  expect(onSendCommand).not.toHaveBeenCalled();
});

it("does not start or submit the composer form when Enter is pressed in a loop field", async () => {
  const onSendCommand = vi.fn(() => true);
  const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
  await using screen = await render(
    <form
      onSubmit={(event) => {
        onSubmit(event.nativeEvent);
        event.preventDefault();
      }}
    >
      {panel({ getPrompt: () => "", onSendCommand })}
    </form>,
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Loop" }));
  await userEvent.click(screen.getByLabelText("Limit"));
  await userEvent.keyboard("{Enter}");
  await userEvent.click(screen.getByLabelText("Condition command"));
  await userEvent.keyboard("{Enter}");
  expect(onSendCommand).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
});

it("reports a rejected send and keeps the controls usable", async () => {
  const onSendCommand = vi.fn(async () => false);
  await using screen = await render(panel({ onSendCommand }), { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Loop" }));
  await userEvent.type(screen.getByLabelText("Limit"), "2");
  await userEvent.click(screen.getByRole("button", { name: "Start loop" }));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Could not send the /loop command.");
});

it.each<{
  loop: OrchestrationV2OmpLoop | null | undefined;
  state: string;
  text: RegExp;
  stop: boolean;
}>([
  { loop: undefined, state: "checking", text: /Checking/, stop: false },
  { loop: null, state: "off", text: /Off/, stop: false },
  { loop: { state: "waiting" }, state: "waiting", text: /Waiting for prompt/, stop: true },
  {
    loop: {
      state: "running",
      limit: { kind: "iterations", initial: 5, remaining: 2 },
      condition: { command: "bun test", until: true },
    },
    state: "running",
    text: /Running · 2 of 5 iterations left · --until bun test/,
    stop: true,
  },
  {
    loop: {
      state: "paused",
      limit: { kind: "duration", durationMs: 120_000, deadlineMs: 4_102_444_800_000 },
      condition: { command: "test -f done", until: false },
    },
    state: "paused",
    text: /Paused · .* left · --while test -f done/,
    stop: true,
  },
])(
  "shows actual loop state '$state' and offers Stop only while active without opening the form",
  async ({ loop, state, text, stop }) => {
    const onStop = vi.fn();
    await using screen = await render(panel({ loop, onStop }), { router: false });
    const status = screen.getByRole("status");
    expect(status.element().textContent).toMatch(text);
    expect(status.element().dataset.ompLoopState).toBe(state);
    expect(screen.getByLabelText("Limit").query()).toBeNull();
    if (stop) {
      await userEvent.click(screen.getByRole("button", { name: "Stop loop" }));
      expect(onStop).toHaveBeenCalledTimes(1);
    } else {
      const stopLabels = [...screen.container.querySelectorAll("button")].map(
        (button) => button.textContent,
      );
      expect(stopLabels).not.toContain("Stop loop");
    }
  },
);

it("lays out the compact and expanded panel without horizontal overflow on desktop and narrow viewports", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await using screen = await render(
    panel({
      loop: {
        state: "running",
        limit: { kind: "iterations", initial: 8, remaining: 5 },
        condition: { command: "bun test", until: true },
      },
      getPrompt: () => "fix the tests",
      onRefresh: () => {},
    }),
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "Stop loop" })).toBeVisible();
  const section = screen.container.querySelector<HTMLElement>("[data-omp-loop-panel]");
  expect(section).not.toBeNull();
  expect(section!.scrollWidth).toBeLessThanOrEqual(section!.clientWidth + 1);

  await userEvent.click(screen.getByRole("button", { name: "Loop" }));
  await expect.element(screen.getByRole("button", { name: "Start loop" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Refresh loop status" })).toBeVisible();

  await page.viewport(375, 800);
  await vi.waitFor(() => expect(section!.getBoundingClientRect().width).toBeLessThanOrEqual(375));
  for (const name of ["Start loop", "Refresh loop status", "Stop loop"]) {
    await expect.element(screen.getByRole("button", { name })).toBeVisible();
  }
  await expect.element(screen.getByLabelText("Limit")).toBeVisible();
  await expect.element(screen.getByLabelText("Condition command")).toBeVisible();
  expect(section!.scrollWidth).toBeLessThanOrEqual(section!.clientWidth + 1);
});

it("shows the error alert without Checking status when initial loop lookup fails", async () => {
  await using screen = await render(panel({ loop: undefined, error: true }), { router: false });
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Could not read or change loop mode.");
  expect(screen.getByRole("status").query()).toBeNull();
  expect(screen.container.textContent).not.toContain("Checking");
});
