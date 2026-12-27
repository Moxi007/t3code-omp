import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2OmpLoop } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { threadEnvironment } from "../../state/threads";
import { ComposerLoopPanel } from "./ComposerLoopPanel";

const POLL_INTERVAL_MS = 1500;
/** After a start, keep polling long enough for the composer's `/loop` message to reach OMP. */
const START_GRACE_MS = 15_000;

/**
 * OMP loop controls and status for one live thread. The status is fetched on mount, refreshed on
 * demand, and polled only while a loop is active or was just started.
 */
export function OmpLoopPanel({
  environmentId,
  threadId,
  instanceId,
  turnActive = false,
  disabled = false,
  refreshToken,
  getPrompt,
  sendLoopCommand,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly turnActive?: boolean;
  readonly disabled?: boolean;
  /** Bumped after the composer sends a `/loop` message, including one typed by hand. */
  readonly refreshToken?: number;
  readonly getPrompt: () => string;
  readonly sendLoopCommand: (command: string) => boolean | Promise<boolean>;
}) {
  const composerCommand = useOrchestrationCommand(threadEnvironment.ompComposer, {
    reportFailure: false,
    reportDefect: false,
  });
  const [loop, setLoop] = useState<OrchestrationV2OmpLoop | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [polling, setPolling] = useState(false);
  const targetKey = `${environmentId}\u0000${threadId}\u0000${instanceId}`;
  const targetKeyRef = useRef(targetKey);
  const hasActiveLoopRef = useRef(false);
  const seenActiveRef = useRef(false);
  const startGraceUntilRef = useRef(0);
  const seenRefreshTokenRef = useRef(0);
  const seenTurnActiveRef = useRef(turnActive);
  const requestRevision = useRef(0);

  const refresh = useStableCallback(async () => {
    const requestKey = targetKeyRef.current;
    if (busy) return;
    const revision = ++requestRevision.current;
    try {
      const result = await composerCommand({
        environmentId,
        input: { threadId, instanceId, type: "loop_status" },
      });
      if (requestKey !== targetKeyRef.current || revision !== requestRevision.current) return;
      if (!AsyncResult.isSuccess(result)) {
        if (hasActiveLoopRef.current) setError(true);
        return;
      }
      const next = result.value.loop ?? null;
      hasActiveLoopRef.current = next !== null;
      setLoop(next);
      setError(false);
      if (next !== null) {
        seenActiveRef.current = true;
        setPolling(true);
      } else {
        const ended = seenActiveRef.current;
        seenActiveRef.current = false;
        if (ended || Date.now() >= startGraceUntilRef.current) setPolling(false);
      }
    } catch {
      if (
        requestKey === targetKeyRef.current &&
        revision === requestRevision.current &&
        hasActiveLoopRef.current
      ) {
        setError(true);
      }
    }
  });

  // Fetch once per thread/instance (the composer keys this panel by target too).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the target guard and reads the new thread's loop status when props change
  useEffect(() => {
    targetKeyRef.current = targetKey;
    void refresh();
  }, [refresh, targetKey]);

  // Re-check once when a turn starts or finishes so externally started/stopped loops sync without idle polling.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes loop status on turn activity transitions
  useEffect(() => {
    if (seenTurnActiveRef.current === turnActive) return;
    seenTurnActiveRef.current = turnActive;
    void refresh();
  }, [refresh, turnActive]);

  // A manually typed `/loop` (or any sent `/loop` message) starts a short poll window.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts grace polling when a /loop message is sent
  useEffect(() => {
    if (
      refreshToken === undefined ||
      refreshToken === 0 ||
      refreshToken === seenRefreshTokenRef.current
    ) {
      return;
    }
    seenRefreshTokenRef.current = refreshToken;
    startGraceUntilRef.current = Date.now() + START_GRACE_MS;
    void refresh();
    const timer = window.setTimeout(() => {
      setPolling(true);
      void refresh();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [refresh, refreshToken]);

  // Poll only while loop mode is active or a just-sent start has not surfaced yet.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts and stops the loop status poll timer with the active state
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [polling, refresh]);

  const sendCommand = useStableCallback(async (command: string) => {
    const sent = await sendLoopCommand(command);
    if (!sent) return false;
    startGraceUntilRef.current = Date.now() + START_GRACE_MS;
    setPolling(true);
    void refresh();
    return true;
  });

  const stop = useStableCallback(async () => {
    if (busy) return;
    // A slow status response from before Stop must not reactivate the loop banner.
    requestRevision.current++;
    setBusy(true);
    try {
      const result = await composerCommand({
        environmentId,
        input: { threadId, instanceId, type: "loop_stop" },
      });
      if (targetKeyRef.current === targetKey) {
        if (!AsyncResult.isSuccess(result)) {
          setError(true);
        } else {
          const next = result.value.loop ?? null;
          hasActiveLoopRef.current = next !== null;
          setLoop(next);
          setError(false);
          if (next === null) {
            seenActiveRef.current = false;
            startGraceUntilRef.current = 0;
            setPolling(false);
          }
        }
      }
    } catch {
      if (targetKeyRef.current === targetKey) setError(true);
    } finally {
      setBusy(false);
    }
  });

  if (loop === null || loop === undefined) return null;

  return (
    <ComposerLoopPanel
      loop={loop}
      busy={busy}
      error={error}
      disabled={disabled}
      getPrompt={getPrompt}
      onSendCommand={sendCommand}
      onStop={() => void stop()}
      onRefresh={() => void refresh()}
    />
  );
}
