import { describe, expect, it } from "vite-plus/test";

import { buildOmpLoopCommand, ompLoopRemainingMs, quoteLoopArgument } from "./ompComposer";

describe("buildOmpLoopCommand", () => {
  it("builds a bare /loop and a prompt/limit loop", () => {
    expect(buildOmpLoopCommand({})).toEqual({ ok: true, command: "/loop" });
    expect(buildOmpLoopCommand({ limit: "5", prompt: " fix the tests " })).toEqual({
      ok: true,
      command: "/loop 5 fix the tests",
    });
  });

  it("supports duration limits in seconds, minutes, hours, and compounds", () => {
    expect(buildOmpLoopCommand({ limit: "30s" })).toEqual({ ok: true, command: "/loop 30s" });
    expect(buildOmpLoopCommand({ limit: "10M", prompt: "iterate" })).toEqual({
      ok: true,
      command: "/loop 10m iterate",
    });
    expect(buildOmpLoopCommand({ limit: "1h30m", condition: "bun test" })).toEqual({
      ok: true,
      command: "/loop 1h30m --until 'bun test'",
    });
    expect(buildOmpLoopCommand({ limit: "2 minutes" })).toEqual({
      ok: false,
      error: "invalid-limit",
    });
  });

  it.each(["0", "-1", "+5", "1.5", "abc", "10x", "1h0m", "9007199254740992"])(
    "rejects a limit that OMP would not parse: %s",
    (limit) => {
      expect(buildOmpLoopCommand({ limit })).toEqual({ ok: false, error: "invalid-limit" });
    },
  );

  it("quotes a condition command and picks the --while / --until flag", () => {
    expect(
      buildOmpLoopCommand({
        limit: "2",
        condition: "bun test",
        conditionMode: "until",
        prompt: "iterate",
      }),
    ).toEqual({ ok: true, command: "/loop 2 --until 'bun test' iterate" });
    expect(buildOmpLoopCommand({ condition: "test -e done", conditionMode: "while" })).toEqual({
      ok: true,
      command: "/loop --while 'test -e done'",
    });
    expect(quoteLoopArgument("echo 'x'")).toBe("'echo '\\''x'\\'''");
    expect(
      buildOmpLoopCommand({ condition: "echo 'x'", conditionMode: "while", prompt: "go" }),
    ).toEqual({ ok: true, command: "/loop --while 'echo '\\''x'\\''' go" });
  });

  it("refuses prompts OMP would misread as flags or as a limit token", () => {
    expect(buildOmpLoopCommand({ prompt: "--until rm -rf" })).toEqual({
      ok: false,
      error: "flag-prompt",
    });
    expect(buildOmpLoopCommand({ limit: "5", prompt: "--while false" })).toEqual({
      ok: false,
      error: "flag-prompt",
    });
    expect(buildOmpLoopCommand({ prompt: "10 things" })).toEqual({
      ok: false,
      error: "numeric-prompt",
    });
    expect(buildOmpLoopCommand({ prompt: "+5 things" })).toEqual({
      ok: false,
      error: "numeric-prompt",
    });
    // An explicit limit or condition keeps a number-leading prompt out of the limit position.
    expect(buildOmpLoopCommand({ limit: "5", prompt: "10 things" })).toEqual({
      ok: true,
      command: "/loop 5 10 things",
    });
    expect(buildOmpLoopCommand({ condition: "true", prompt: "10 things" })).toEqual({
      ok: true,
      command: "/loop --until 'true' 10 things",
    });
  });
});

describe("ompLoopRemainingMs", () => {
  it("reads a duration deadline and ignores other limits", () => {
    expect(
      ompLoopRemainingMs(
        {
          state: "running",
          limit: { kind: "duration", durationMs: 5000, deadlineMs: 12_000 },
        },
        9_500,
      ),
    ).toBe(2500);
    expect(
      ompLoopRemainingMs(
        {
          state: "running",
          limit: { kind: "iterations", initial: 3, remaining: 1 },
        },
        9_500,
      ),
    ).toBeNull();
    expect(
      ompLoopRemainingMs(
        { state: "paused", limit: { kind: "duration", durationMs: 5000, deadlineMs: 9_000 } },
        9_500,
      ),
    ).toBe(0);
  });
});
