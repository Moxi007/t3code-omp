import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  canImportAcpSession,
  canSignOutOfAcpAgent,
  createAcpSessionList,
  EMPTY_ACP_SESSION_LIST,
  needsAcpSessionImport,
} from "@t3tools/client-runtime/acp-sessions";
import type {
  AcpRegistryConfigurableProvider,
  AcpRegistrySession,
} from "@t3tools/contracts/acpRegistry";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useEnvironmentScope, readEnvironmentScope } from "~/state/session";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type M, msg, T, useGT, useMessages } from "gt-react";

import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

interface AcpSessionProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>, m: M) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add({
    type: "error",
    title,
    description:
      error instanceof Error
        ? (thrownErrorMessage(error, m) ?? error.message)
        : m(msg("The ACP operation failed.")),
  });
}

function parseProviderHeaders(
  text: string,
  m: M,
):
  | { readonly ok: true; readonly headers: Record<string, string> | undefined }
  | { readonly ok: false; readonly error: string } {
  if (text.trim().length === 0) return { ok: true, headers: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : m(msg("Headers must be valid JSON.")),
    };
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Object.values(parsed).every((value) => typeof value === "string")
  ) {
    return { ok: false, error: m(msg("Headers must be a JSON object with string values.")) };
  }
  return { ok: true, headers: parsed as Record<string, string> };
}

const NO_SUBSCRIPTION = () => () => {};
const NO_SESSIONS = () => EMPTY_ACP_SESSION_LIST;
const OMP_PROVIDER_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "openai-codex-responses",
  "azure-openai-responses",
  "bedrock-converse-stream",
  "google-vertex",
] as const;

interface AcpSessionManagementProps {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly projects: ReadonlyArray<AcpSessionProject>;
  readonly readOnly: boolean;
}

export function AcpSessionManagementSection(props: AcpSessionManagementProps) {
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null>(null);
  const projectId =
    props.projects.find((project) => project.id === selectedProjectId)?.id ??
    props.projects[0]?.id ??
    null;
  if (selectedProjectId !== projectId) setSelectedProjectId(projectId);

  return (
    <InstanceSessionManagement
      key={JSON.stringify([props.environmentId, props.instanceId])}
      {...props}
      projectId={projectId}
      onProjectChange={setSelectedProjectId}
    />
  );
}

function InstanceSessionManagement(
  props: AcpSessionManagementProps & {
    readonly projectId: ProjectId | null;
    readonly onProjectChange: (projectId: ProjectId) => void;
  },
) {
  const m = useMessages();
  const gt = useGT();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const { projectId } = props;
  const selectedProject = props.projects.find((project) => project.id === projectId);
  const projectGeneration = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Late continuations must not act on a replaced project scope.
  useLayoutEffect(() => {
    return () => {
      projectGeneration.current += 1;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retiring a project invalidates its pending operations even when the instance stays mounted.
  }, [projectId]);
  const createList = () =>
    projectId === null
      ? null
      : createAcpSessionList({
          environmentId: props.environmentId,
          instanceId: props.instanceId,
          projectId,
        });
  const [list, setList] = useState(createList);
  const { sessions, nextCursor, loading, importingId, deletingId } = useSyncExternalStore(
    list?.subscribe ?? NO_SUBSCRIPTION,
    list?.getState ?? NO_SESSIONS,
  );
  const [loggingOut, setLoggingOut] = useState(false);
  const [providers, setProviders] = useState<ReadonlyArray<AcpRegistryConfigurableProvider>>([]);
  const [loadingProviders, setLoadingProviders] = useState(false);
  const [savingProviderId, setSavingProviderId] = useState<string | null>(null);
  const [providerDrafts, setProviderDrafts] = useState<
    Readonly<
      Record<
        string,
        {
          apiType: string;
          baseUrl: string;
          headers: string;
          apiKey: string;
          clearApiKey: boolean;
        }
      >
    >
  >({});
  const [newProvider, setNewProvider] = useState<{
    readonly providerId: string;
    readonly apiType: string;
    readonly baseUrl: string;
    readonly headers: string;
    readonly apiKey: string;
  } | null>(null);
  const [previousProjectId, setPreviousProjectId] = useState(projectId);
  if (previousProjectId !== projectId) {
    setPreviousProjectId(projectId);
    setList(createList);
    setProviders([]);
    setLoadingProviders(false);
    setSavingProviderId(null);
    setProviderDrafts({});
    setNewProvider(null);
  }
  const listSessions = useAtomCommand(serverEnvironment.listAcpRegistrySessions, {
    reportFailure: false,
  });
  const importSession = useAtomCommand(serverEnvironment.importAcpRegistrySession, {
    reportFailure: false,
  });
  const deleteSession = useAtomCommand(serverEnvironment.deleteAcpRegistrySession, {
    reportFailure: false,
  });
  const listProviders = useAtomCommand(serverEnvironment.listAcpRegistryProviders, {
    reportFailure: false,
  });
  const setProvider = useAtomCommand(serverEnvironment.setAcpRegistryProvider, {
    reportFailure: false,
  });
  const disableProvider = useAtomCommand(serverEnvironment.disableAcpRegistryProvider, {
    reportFailure: false,
  });
  const logout = useAtomCommand(serverEnvironment.logoutAcpRegistry, { reportFailure: false });
  const canList = props.provider.nativeSessions?.canList === true;
  const canImport = canImportAcpSession(props.provider);
  const canLogout = canSignOutOfAcpAgent(props.provider);
  const canDelete = props.provider.nativeSessions?.canDelete === true;
  const canConfigureProviders = props.provider.configurableProviders === true;
  const isOmp = props.provider.driver === "ohMyPi";
  const needsProject = projectId === null && !isOmp;
  const projectOperationPending =
    loading ||
    importingId !== null ||
    deletingId !== null ||
    loadingProviders ||
    savingProviderId !== null;

  if (!canList && !canLogout && !canConfigureProviders) return null;

  const loadSessions = async (cursor?: string) => {
    const generation = projectGeneration.current;
    const result = await list?.load(listSessions, cursor);
    if (result && generation === projectGeneration.current) {
      reportFailure(gt`Could not list ACP sessions`, result, m);
    }
  };

  const importNativeSession = async (session: AcpRegistrySession) => {
    const generation = projectGeneration.current;
    if (!readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)) return;
    const result = await list?.importSession(session, importSession);
    if (!result || generation !== projectGeneration.current) return;
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: result.value.imported ? gt`ACP session imported` : gt`ACP session already imported`,
      });
    }
    reportFailure(gt`Could not import ACP session`, result, m);
  };

  const deleteNativeSession = async (session: AcpRegistrySession) => {
    const generation = projectGeneration.current;
    if (deletingId !== null || session.importedThreadId !== null) return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Permanently delete native ACP session "${{ session: session.title ?? session.sessionId }}"?`,
      { variant: "destructive" },
    );
    if (
      generation !== projectGeneration.current ||
      !confirmed ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const result = await list?.deleteSession(session, deleteSession);
    if (result && generation === projectGeneration.current) {
      reportFailure(gt`Could not delete ACP session`, result, m);
    }
  };

  const loadProviders = async (resetProviderId?: string) => {
    const generation = projectGeneration.current;
    if ((projectId === null && !isOmp) || loadingProviders) return;
    setLoadingProviders(true);
    const result = await listProviders({
      environmentId: props.environmentId,
      input: {
        instanceId: props.instanceId,
        ...(projectId === null ? {} : { projectId }),
      },
    });
    if (generation !== projectGeneration.current) return;
    setLoadingProviders(false);
    if (result._tag === "Success") {
      setProviders(result.value.providers);
      setProviderDrafts((current) =>
        Object.fromEntries(
          result.value.providers.map((provider) => [
            provider.providerId,
            (resetProviderId !== undefined && provider.providerId !== resetProviderId
              ? current[provider.providerId]
              : undefined) ?? {
              apiType: provider.current?.apiType ?? provider.supported[0] ?? "",
              baseUrl: provider.current?.baseUrl ?? "",
              headers: "",
              apiKey: "",
              clearApiKey: false,
            },
          ]),
        ),
      );
      return;
    }
    reportFailure(
      isOmp ? gt`Could not list OMP providers` : gt`Could not list ACP providers`,
      result,
      m,
    );
  };

  const saveProvider = async (provider: AcpRegistryConfigurableProvider) => {
    const generation = projectGeneration.current;
    if (
      !readEnvironmentScope(props.environmentId, AuthProvidersManageScope) ||
      (projectId === null && !isOmp) ||
      savingProviderId !== null ||
      loadingProviders
    )
      return;
    const draft = providerDrafts[provider.providerId];
    if (draft === undefined || draft.apiType.length === 0 || draft.baseUrl.length === 0) return;
    const parsedHeaders = parseProviderHeaders(draft.headers, m);
    if (!parsedHeaders.ok) {
      toastManager.add({
        type: "error",
        title: gt`Invalid provider headers`,
        description: parsedHeaders.error,
      });
      return;
    }
    const headers = parsedHeaders.headers;
    const apiKey = draft.apiKey.trim();
    setSavingProviderId(provider.providerId);
    const result = await setProvider({
      environmentId: props.environmentId,
      input: {
        instanceId: props.instanceId,
        ...(projectId === null ? {} : { projectId }),
        providerId: provider.providerId,
        apiType: draft.apiType,
        baseUrl: draft.baseUrl,
        ...(headers === undefined ? {} : { headers }),
        ...(isOmp
          ? apiKey.length > 0
            ? { apiKey }
            : draft.clearApiKey
              ? { apiKey: "" }
              : {}
          : {}),
      },
    });
    if (generation !== projectGeneration.current) return;
    setSavingProviderId(null);
    if (result._tag === "Success") {
      await loadProviders(provider.providerId);
      return;
    }
    reportFailure(
      isOmp ? gt`Could not configure OMP provider` : gt`Could not configure ACP provider`,
      result,
      m,
    );
  };

  const addProvider = async () => {
    const generation = projectGeneration.current;
    if (
      !isOmp ||
      newProvider === null ||
      savingProviderId !== null ||
      loadingProviders ||
      !readEnvironmentScope(props.environmentId, AuthProvidersManageScope)
    )
      return;
    const providerId = newProvider.providerId.trim();
    if (
      providerId.length === 0 ||
      newProvider.apiType.length === 0 ||
      newProvider.baseUrl.trim().length === 0
    )
      return;
    if (providers.some((provider) => provider.providerId === providerId)) {
      toastManager.add({
        type: "error",
        title: gt`Provider already exists`,
        description: gt`Edit the existing provider instead of adding it again.`,
      });
      return;
    }
    const parsedHeaders = parseProviderHeaders(newProvider.headers, m);
    if (!parsedHeaders.ok) {
      toastManager.add({
        type: "error",
        title: gt`Invalid provider headers`,
        description: parsedHeaders.error,
      });
      return;
    }
    const headers = parsedHeaders.headers;
    const apiKey = newProvider.apiKey.trim();
    setSavingProviderId(providerId);
    const result = await setProvider({
      environmentId: props.environmentId,
      input: {
        instanceId: props.instanceId,
        ...(projectId === null ? {} : { projectId }),
        providerId,
        apiType: newProvider.apiType,
        baseUrl: newProvider.baseUrl,
        ...(headers === undefined ? {} : { headers }),
        ...(apiKey.length > 0 ? { apiKey } : {}),
      },
    });
    if (generation !== projectGeneration.current) return;
    setSavingProviderId(null);
    if (result._tag === "Success") {
      setNewProvider(null);
      await loadProviders(providerId);
      return;
    }
    reportFailure(gt`Could not add OMP provider`, result, m);
  };

  const enableProvider = async (provider: AcpRegistryConfigurableProvider) => {
    const generation = projectGeneration.current;
    if (!isOmp || savingProviderId !== null || loadingProviders || provider.current === null)
      return;
    if (!readEnvironmentScope(props.environmentId, AuthProvidersManageScope)) return;
    setSavingProviderId(provider.providerId);
    const result = await setProvider({
      environmentId: props.environmentId,
      input: {
        instanceId: props.instanceId,
        ...(projectId === null ? {} : { projectId }),
        providerId: provider.providerId,
        apiType: provider.current.apiType,
        baseUrl: provider.current.baseUrl,
      },
    });
    if (generation !== projectGeneration.current) return;
    setSavingProviderId(null);
    if (result._tag === "Success") {
      await loadProviders(provider.providerId);
      return;
    }
    reportFailure(gt`Could not enable OMP provider`, result, m);
  };

  const disableConfiguredProvider = async (provider: AcpRegistryConfigurableProvider) => {
    const generation = projectGeneration.current;
    if (
      (projectId === null && !isOmp) ||
      savingProviderId !== null ||
      loadingProviders ||
      provider.required
    )
      return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      isOmp
        ? gt`Disable OMP provider "${{ provider: provider.providerId }}"? Its saved configuration and key stay in models.yml.`
        : gt`Disable ACP provider "${{ provider: provider.providerId }}"?`,
      { variant: "destructive" },
    );
    if (
      generation !== projectGeneration.current ||
      !confirmed ||
      !readEnvironmentScope(props.environmentId, AuthProvidersManageScope)
    )
      return;
    setSavingProviderId(provider.providerId);
    const result = await disableProvider({
      environmentId: props.environmentId,
      input: {
        instanceId: props.instanceId,
        ...(projectId === null ? {} : { projectId }),
        providerId: provider.providerId,
      },
    });
    if (generation !== projectGeneration.current) return;
    setSavingProviderId(null);
    if (result._tag === "Success") {
      await loadProviders(provider.providerId);
      return;
    }
    reportFailure(
      isOmp ? gt`Could not disable OMP provider` : gt`Could not disable ACP provider`,
      result,
      m,
    );
  };

  const logoutProvider = async () => {
    if (loggingOut || !readEnvironmentScope(props.environmentId, AuthProvidersManageScope)) return;
    setLoggingOut(true);
    const result = await logout({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    });
    setLoggingOut(false);
    if (result._tag === "Success") {
      list?.clear();
      return;
    }
    reportFailure(gt`Could not log out of ACP agent`, result, m);
  };

  return (
    <div className="grid gap-3">
      <SettingsRow
        title={gt`Native sessions`}
        description={gt`Resume agent-owned conversations as T3 threads.`}
        status={
          canList && props.projects.length === 0
            ? gt`Add a project before importing sessions.`
            : undefined
        }
        control={
          <div className="flex flex-wrap items-center gap-2">
            {canLogout ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={props.readOnly || loggingOut}
                onClick={() => void logoutProvider()}
              >
                {loggingOut ? gt`Logging out` : gt`Log out`}
              </Button>
            ) : null}
            {canList && props.projects.length > 0 ? (
              <>
                <Select
                  value={projectId ?? ""}
                  disabled={!canRead || projectOperationPending}
                  onValueChange={(value) => {
                    if (value === null) return;
                    props.onProjectChange(value as ProjectId);
                  }}
                >
                  <SelectTrigger
                    aria-label={gt`Project for ACP sessions`}
                    className="w-40"
                    size="sm"
                  >
                    <SelectValue
                      dir={selectedProject ? textDirection(selectedProject.title) : undefined}
                    >
                      {selectedProject?.title}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {props.projects.map((project) => (
                      <SelectItem key={project.id} value={project.id} label={project.title}>
                        <span dir={textDirection(project.title)}>{project.title}</span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canRead || loading || projectId === null}
                  onClick={() => void loadSessions()}
                >
                  {loading ? gt`Loading` : sessions.length === 0 ? gt`List sessions` : gt`Refresh`}
                </Button>
              </>
            ) : null}
          </div>
        }
      >
        {canList && (sessions.length > 0 || nextCursor !== null) ? (
          <>
            {sessions.length > 0 ? (
              <div className="divide-y divide-border/60 border-y border-border/60">
                {sessions.map((session) => (
                  <div
                    key={session.sessionId}
                    className="flex min-w-0 items-center justify-between gap-3 py-2"
                  >
                    <div className="min-w-0">
                      <p dir="auto" className="truncate text-xs text-foreground">
                        {session.title ?? session.sessionId}
                      </p>
                      <code className="block truncate text-3xs text-muted-foreground">
                        {session.sessionId}
                      </code>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        disabled={
                          !canOperate ||
                          !canImport ||
                          !needsAcpSessionImport(session) ||
                          importingId !== null
                        }
                        onClick={() => void importNativeSession(session)}
                      >
                        {!needsAcpSessionImport(session)
                          ? gt`Imported`
                          : importingId === session.sessionId
                            ? gt`Importing`
                            : gt({ context: "verb" })`Import`}
                      </Button>
                      {canDelete ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-muted"
                          disabled={
                            !canOperate || session.importedThreadId !== null || deletingId !== null
                          }
                          onClick={() => void deleteNativeSession(session)}
                        >
                          {deletingId === session.sessionId
                            ? gt`Deleting`
                            : gt({ context: "verb, deletes a session" })`Delete`}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}

            {nextCursor !== null ? (
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                className="w-fit"
                disabled={!canRead || loading}
                onClick={() => void loadSessions(nextCursor)}
              >
                {loading ? gt`Loading` : gt`Load more`}
              </Button>
            ) : null}
          </>
        ) : null}
      </SettingsRow>

      {canConfigureProviders ? (
        <div className="grid gap-3 border-t border-border/60 px-3 py-3 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-medium text-foreground">
                {isOmp ? <T>OMP providers</T> : <T>Agent providers</T>}
              </p>
              <p className="text-xs text-muted-foreground">
                {isOmp ? (
                  <T>
                    Configure custom providers in OMP models.yml. Keys and headers are write-only.
                  </T>
                ) : (
                  <T>Configure non-secret routing. Headers are write-only.</T>
                )}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {isOmp ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={props.readOnly || loadingProviders || savingProviderId !== null}
                  onClick={() =>
                    setNewProvider((current) =>
                      current === null
                        ? {
                            providerId: "",
                            apiType: OMP_PROVIDER_PROTOCOLS[0],
                            baseUrl: "",
                            headers: "",
                            apiKey: "",
                          }
                        : null,
                    )
                  }
                >
                  {newProvider === null ? gt`Add provider` : gt`Cancel`}
                </Button>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!canRead || loadingProviders || savingProviderId !== null || needsProject}
                onClick={() => void loadProviders()}
              >
                {loadingProviders
                  ? gt`Loading`
                  : providers.length === 0
                    ? gt`List providers`
                    : gt`Refresh`}
              </Button>
            </div>
          </div>

          {!isOmp && !canList && props.projects.length > 1 ? (
            <Select
              value={projectId ?? ""}
              disabled={!canRead || projectOperationPending}
              onValueChange={(value) => {
                if (value === null) return;
                props.onProjectChange(value as ProjectId);
              }}
            >
              <SelectTrigger
                aria-label={gt`Project for ACP providers`}
                className="min-w-48"
                size="xs"
              >
                <SelectValue
                  dir={selectedProject ? textDirection(selectedProject.title) : undefined}
                >
                  {selectedProject?.title}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {props.projects.map((project) => (
                  <SelectItem key={project.id} value={project.id} label={project.title}>
                    <span dir={textDirection(project.title)}>{project.title}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}

          {newProvider !== null ? (
            <div className="grid gap-2 border-y border-border/60 py-3">
              <Input
                size="sm"
                aria-label={gt`New OMP provider ID`}
                placeholder={gt`Provider ID, e.g. my-gateway`}
                value={newProvider.providerId}
                disabled={props.readOnly || savingProviderId !== null}
                onValueChange={(value) => setNewProvider({ ...newProvider, providerId: value })}
              />
              <div className="grid gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
                <Select
                  value={newProvider.apiType}
                  disabled={props.readOnly || savingProviderId !== null}
                  onValueChange={(value) => {
                    if (value !== null) setNewProvider({ ...newProvider, apiType: value });
                  }}
                >
                  <SelectTrigger aria-label={gt`New OMP provider protocol`} size="sm">
                    <SelectValue>{newProvider.apiType}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {OMP_PROVIDER_PROTOCOLS.map((protocol) => (
                      <SelectItem key={protocol} value={protocol}>
                        {protocol}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Input
                  size="sm"
                  type="url"
                  aria-label={gt`New OMP provider base URL`}
                  placeholder="https://api.example.com"
                  value={newProvider.baseUrl}
                  disabled={props.readOnly || savingProviderId !== null}
                  onValueChange={(value) => setNewProvider({ ...newProvider, baseUrl: value })}
                />
              </div>
              <Input
                size="sm"
                type="password"
                autoComplete="off"
                aria-label={gt`New OMP provider API key`}
                placeholder={gt`API key or environment variable name`}
                value={newProvider.apiKey}
                disabled={props.readOnly || savingProviderId !== null}
                onValueChange={(value) => setNewProvider({ ...newProvider, apiKey: value })}
              />
              <Input
                size="sm"
                type="password"
                aria-label={gt`New OMP provider headers JSON`}
                placeholder={gt`Write-only headers JSON, e.g. ${{ example: '{"Authorization":"Bearer …"}' }}`}
                value={newProvider.headers}
                disabled={props.readOnly || savingProviderId !== null}
                onValueChange={(value) => setNewProvider({ ...newProvider, headers: value })}
              />
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={
                    props.readOnly ||
                    savingProviderId !== null ||
                    loadingProviders ||
                    newProvider.providerId.trim().length === 0 ||
                    newProvider.apiType.length === 0 ||
                    newProvider.baseUrl.trim().length === 0
                  }
                  onClick={() => void addProvider()}
                >
                  {savingProviderId === newProvider.providerId.trim()
                    ? gt`Saving`
                    : gt`Save new provider`}
                </Button>
              </div>
            </div>
          ) : null}

          {providers.length > 0 ? (
            <div className="divide-y divide-border/60 border-y border-border/60">
              {providers.map((provider) => {
                const draft = providerDrafts[provider.providerId] ?? {
                  apiType: provider.current?.apiType ?? provider.supported[0] ?? "",
                  baseUrl: provider.current?.baseUrl ?? "",
                  headers: "",
                  apiKey: "",
                  clearApiKey: false,
                };
                const updateDraft = (update: Partial<typeof draft>) =>
                  setProviderDrafts((current) => ({
                    ...current,
                    [provider.providerId]: { ...draft, ...update },
                  }));
                return (
                  <div key={provider.providerId} className="grid gap-2 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-foreground">
                          {provider.providerId}
                        </p>
                        <p className="text-3xs text-muted-foreground">
                          {(isOmp && provider.disabled === true) || provider.current === null
                            ? gt({ context: "ACP provider status" })`Disabled`
                            : gt`Configured`}
                          {provider.required ? ` · ${gt`Required`}` : ""}
                          {isOmp && provider.hasApiKey === true ? ` · ${gt`Key saved`}` : ""}
                          {isOmp && provider.hasHeaders === true ? ` · ${gt`Headers saved`}` : ""}
                        </p>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={
                            props.readOnly ||
                            savingProviderId !== null ||
                            loadingProviders ||
                            draft.apiType.length === 0 ||
                            draft.baseUrl.length === 0
                          }
                          onClick={() => void saveProvider(provider)}
                        >
                          {savingProviderId === provider.providerId
                            ? gt`Saving`
                            : gt({ context: "verb" })`Save`}
                        </Button>
                        {isOmp && provider.disabled === true && provider.current !== null ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={
                              props.readOnly || savingProviderId !== null || loadingProviders
                            }
                            onClick={() => void enableProvider(provider)}
                          >
                            <T>Enable</T>
                          </Button>
                        ) : !provider.required && provider.current !== null ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost-muted"
                            disabled={
                              props.readOnly || savingProviderId !== null || loadingProviders
                            }
                            onClick={() => void disableConfiguredProvider(provider)}
                          >
                            <T>Disable</T>
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
                      <Select
                        value={draft.apiType}
                        disabled={props.readOnly || savingProviderId !== null}
                        onValueChange={(value) => {
                          if (value !== null) updateDraft({ apiType: value });
                        }}
                      >
                        <SelectTrigger
                          aria-label={gt`${{ provider: provider.providerId }} protocol`}
                          size="sm"
                        >
                          <SelectValue>{draft.apiType}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {provider.supported.map((protocol) => (
                            <SelectItem key={protocol} value={protocol}>
                              {protocol}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      <Input
                        size="sm"
                        type="url"
                        aria-label={gt`${{ provider: provider.providerId }} base URL`}
                        placeholder="https://api.example.com"
                        value={draft.baseUrl}
                        disabled={props.readOnly || savingProviderId !== null}
                        onValueChange={(value) => updateDraft({ baseUrl: value })}
                      />
                    </div>
                    {isOmp ? (
                      provider.hasApiKey === true ? (
                        <div className="flex items-center gap-2">
                          <Input
                            size="sm"
                            className="min-w-0 flex-1"
                            type="password"
                            autoComplete="off"
                            aria-label={gt`${{ provider: provider.providerId }} API key`}
                            placeholder={
                              draft.clearApiKey
                                ? gt`Saved key will be removed on save`
                                : gt`Leave blank to keep the saved key`
                            }
                            value={draft.apiKey}
                            disabled={props.readOnly || savingProviderId !== null}
                            onValueChange={(value) =>
                              updateDraft({ apiKey: value, clearApiKey: false })
                            }
                          />
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={props.readOnly || savingProviderId !== null}
                            onClick={() =>
                              updateDraft(
                                draft.clearApiKey
                                  ? { clearApiKey: false }
                                  : { apiKey: "", clearApiKey: true },
                              )
                            }
                          >
                            {draft.clearApiKey ? gt`Keep key` : gt`Clear key`}
                          </Button>
                        </div>
                      ) : (
                        <Input
                          size="sm"
                          type="password"
                          autoComplete="off"
                          aria-label={gt`${{ provider: provider.providerId }} API key`}
                          placeholder={gt`API key or environment variable name`}
                          value={draft.apiKey}
                          disabled={props.readOnly || savingProviderId !== null}
                          onValueChange={(value) =>
                            updateDraft({ apiKey: value, clearApiKey: false })
                          }
                        />
                      )
                    ) : null}
                    <Input
                      size="sm"
                      type="password"
                      aria-label={gt`${{ provider: provider.providerId }} write-only headers JSON`}
                      placeholder={
                        isOmp && provider.hasHeaders === true
                          ? gt`Enter JSON to replace saved headers, or leave blank to keep them`
                          : gt`Write-only headers JSON, e.g. ${{ example: '{"Authorization":"Bearer …"}' }}`
                      }
                      value={draft.headers}
                      disabled={props.readOnly || savingProviderId !== null}
                      onValueChange={(value) => updateDraft({ headers: value })}
                    />
                    {isOmp &&
                    provider.current !== null &&
                    draft.baseUrl.trim() !== provider.current.baseUrl &&
                    (provider.hasApiKey === true || provider.hasHeaders === true) ? (
                      <p className="text-3xs text-muted-foreground">
                        <T>
                          Changing the base URL removes the saved key and headers unless you enter
                          replacements.
                        </T>
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
