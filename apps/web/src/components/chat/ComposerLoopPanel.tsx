import type { OrchestrationV2OmpLoop } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react";
import { useEffect, useId, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  buildOmpLoopCommand,
  ompLoopRemainingMs,
  type OmpLoopCommandError,
  type OmpLoopConditionMode,
} from "./ompComposer";

export interface ComposerLoopPanelProps {
  /** `undefined` before the first status answer, `null` when loop mode is off. */
  readonly loop: OrchestrationV2OmpLoop | null | undefined;
  readonly busy?: boolean;
  readonly error?: boolean;
  readonly disabled?: boolean;
  readonly getPrompt: () => string;
  readonly onSendCommand: (command: string) => boolean | Promise<boolean>;
  readonly onStop: () => void;
  readonly onRefresh?: () => void;
}

function formatRemaining(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

export function ComposerLoopPanel({
  loop,
  busy = false,
  error = false,
  disabled = false,
  getPrompt,
  onSendCommand,
  onStop,
  onRefresh,
}: ComposerLoopPanelProps) {
  const gt = useGT();
  const formId = useId();
  const limitId = useId();
  const conditionId = useId();
  const modeId = useId();
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState("");
  const [condition, setCondition] = useState("");
  const [conditionMode, setConditionMode] = useState<OmpLoopConditionMode>("until");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks a duration-limited loop countdown without re-rendering unchanged states
  useEffect(() => {
    if (loop?.limit?.kind !== "duration") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [loop?.limit?.kind]);

  const validationMessage = (errorCode: OmpLoopCommandError): string => {
    if (errorCode === "invalid-limit") {
      return gt`Enter a whole number above 0 or a duration like 30m, 10m, or 1h30m.`;
    }
    if (errorCode === "flag-prompt") {
      return gt`The message cannot start with "--" because OMP would read it as a loop flag.`;
    }
    return gt`Add a count or duration, or do not start the message with a number.`;
  };

  const start = async () => {
    if (disabled || busy || sending) return;
    const built = buildOmpLoopCommand({
      limit,
      condition,
      conditionMode,
      prompt: getPrompt(),
    });
    if (!built.ok) {
      setValidationError(validationMessage(built.error));
      return;
    }
    setValidationError(null);
    setSendError(false);
    setSending(true);
    try {
      const sent = await onSendCommand(built.command);
      if (!sent) setSendError(true);
    } catch {
      setSendError(true);
    } finally {
      setSending(false);
    }
  };

  const toggleExpanded = () => {
    setValidationError(null);
    setSendError(false);
    if (!expanded) onRefresh?.();
    setExpanded((open) => !open);
  };

  const stateLabel =
    loop === undefined
      ? error
        ? null
        : gt`Checking…`
      : loop === null
        ? gt`Off`
        : loop.state === "waiting"
          ? gt`Waiting for prompt`
          : loop.state === "running"
            ? gt`Running`
            : gt`Paused`;

  const limitText =
    loop?.limit?.kind === "iterations"
      ? gt`${{ remaining: loop.limit.remaining }} of ${{ initial: loop.limit.initial }} iterations left`
      : loop?.limit?.kind === "duration"
        ? gt`${{ remaining: formatRemaining(ompLoopRemainingMs(loop, now) ?? 0) }} left`
        : null;
  const conditionText =
    loop?.condition === undefined
      ? null
      : `${loop.condition.until ? "--until" : "--while"} ${loop.condition.command}`;
  const active = loop !== null && loop !== undefined;

  return (
    <section
      aria-label={gt`OMP loop`}
      data-omp-loop-panel="true"
      className="mb-2 flex min-w-0 flex-col gap-2 text-xs"
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) {
          return;
        }
        // Enter inside the loop fields must neither send the composer form nor start an unbounded loop.
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-expanded={expanded}
          aria-controls={formId}
          onClick={toggleExpanded}
        >
          {gt`Loop`}
        </Button>
        {stateLabel === null ? null : (
          <span
            role="status"
            aria-live="polite"
            data-omp-loop-state={loop === undefined ? "checking" : (loop?.state ?? "off")}
            className={loop?.state === "running" ? "text-foreground" : "text-muted-foreground"}
          >
            {stateLabel}
            {limitText === null ? null : ` · ${limitText}`}
            {conditionText === null ? null : ` · ${conditionText}`}
          </span>
        )}
        {active ? (
          <Button type="button" size="xs" variant="outline" disabled={busy} onClick={onStop}>
            {gt`Stop loop`}
          </Button>
        ) : null}
      </div>

      {expanded ? (
        <div
          id={formId}
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-xl border border-border/60 bg-muted/30 px-3 py-2 text-xs"
        >
          <label htmlFor={limitId} className="flex items-center gap-1.5 text-muted-foreground">
            <span>{gt`Limit`}</span>
            <Input
              id={limitId}
              nativeInput
              size="compact"
              autoComplete="off"
              placeholder={gt`5 or 30m`}
              value={limit}
              disabled={disabled || busy || sending}
              className="w-24"
              onChange={(event) => {
                setLimit(event.currentTarget.value);
                setValidationError(null);
              }}
            />
          </label>
          <label htmlFor={modeId} className="flex items-center gap-1.5 text-muted-foreground">
            <span>{gt`Condition`}</span>
            <select
              id={modeId}
              value={conditionMode}
              disabled={disabled || busy || sending}
              className="h-7 rounded-md border border-input bg-background px-1.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onChange={(event) => {
                setConditionMode(event.currentTarget.value as OmpLoopConditionMode);
                setValidationError(null);
              }}
            >
              <option value="until">{gt`until it succeeds (retry on failure)`}</option>
              <option value="while">{gt`while it succeeds (stop on failure)`}</option>
            </select>
          </label>
          <Input
            id={conditionId}
            aria-label={gt`Condition command`}
            nativeInput
            size="compact"
            font="mono"
            autoComplete="off"
            placeholder={gt`e.g. bun test`}
            value={condition}
            disabled={disabled || busy || sending}
            className="min-w-32 flex-1"
            onChange={(event) => {
              setCondition(event.currentTarget.value);
              setValidationError(null);
            }}
          />
          <Button
            type="button"
            size="xs"
            disabled={disabled || busy || sending}
            onClick={() => void start()}
          >
            {gt`Start loop`}
          </Button>
          {onRefresh === undefined ? null : (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={gt`Refresh loop status`}
              onClick={onRefresh}
            >
              {gt`Refresh`}
            </Button>
          )}
          <p className="w-full text-muted-foreground">
            {gt`Sends /loop with the composer text as the loop prompt.`}
          </p>
        </div>
      ) : null}

      {validationError !== null || sendError || error ? (
        <p role="alert" className="w-full text-destructive">
          {validationError ??
            (sendError
              ? gt`Could not send the /loop command.`
              : gt`Could not read or change loop mode.`)}
        </p>
      ) : null}
    </section>
  );
}
