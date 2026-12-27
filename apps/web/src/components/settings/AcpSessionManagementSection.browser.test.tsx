import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";

import { act, render } from "../../../test/render";

const commands = vi.hoisted(() => ({
  list: vi.fn(),
  import: vi.fn(),
  delete: vi.fn(),
  listProviders: vi.fn(),
  setProvider: vi.fn(),
  disableProvider: vi.fn(),
  logout: vi.fn(),
}));
const grants = vi.hoisted(() => ({ scopes: new Set<string>() }));
const dialogs = vi.hoisted(() => ({ confirm: vi.fn() }));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => grants.scopes.has(scope)) as never,
  readEnvironmentScope: ((_id: unknown, scope: string) => grants.scopes.has(scope)) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const { serverEnvironment } = await import("../../state/server");
  const byAtom = new Map<unknown, unknown>([
    [serverEnvironment.listAcpRegistrySessions, commands.list],
    [serverEnvironment.importAcpRegistrySession, commands.import],
    [serverEnvironment.deleteAcpRegistrySession, commands.delete],
    [serverEnvironment.listAcpRegistryProviders, commands.listProviders],
    [serverEnvironment.setAcpRegistryProvider, commands.setProvider],
    [serverEnvironment.disableAcpRegistryProvider, commands.disableProvider],
    [serverEnvironment.logoutAcpRegistry, commands.logout],
  ]);
  return {
    ...(await original()),
    useAtomCommand: ((atom: unknown) => byAtom.get(atom)) as never,
  };
});
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () => ({ dialogs }) as never,
}));

import { AcpSessionManagementSection } from "./AcpSessionManagementSection";

const environmentId = EnvironmentId.make("remote-device");
const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
const projectId = ProjectId.make("project-antigravity");
const session = {
  sessionId: "native-session-1",
  cwd: "/workspace/antigravity",
  additionalDirectories: [],
  title: "Native Antigravity session",
  updatedAt: "2026-08-23T00:00:00Z",
  importedThreadId: null,
} as const;
const provider = {
  instanceId,
  driver: ProviderDriverKind.make("acpRegistry"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", canLogout: true },
  nativeSessions: { canList: true, canLoad: true, canResume: true, canDelete: true },
  configurableProviders: true,
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
} satisfies ServerProvider;

const project = { id: projectId, title: "Antigravity", workspaceRoot: session.cwd };
const replacement = {
  id: ProjectId.make("replacement"),
  title: "Replacement",
  workspaceRoot: "/replacement",
};
type Projects = ComponentProps<typeof AcpSessionManagementSection>["projects"];

async function renderSection(
  options: {
    canList?: boolean;
    projects?: Projects;
    providerOverride?: Partial<ServerProvider>;
    readOnly?: boolean;
  } = {},
) {
  const section = (projects = options.projects ?? [project]) => (
    <AcpSessionManagementSection
      environmentId={environmentId}
      instanceId={instanceId}
      provider={{
        ...provider,
        ...options.providerOverride,
        nativeSessions: {
          ...provider.nativeSessions,
          ...options.providerOverride?.nativeSessions,
          canList: options.canList ?? options.providerOverride?.nativeSessions?.canList ?? true,
        },
      }}
      projects={projects}
      readOnly={options.readOnly ?? false}
    />
  );
  const screen = await render(section());
  const button = (label: string) => {
    const found = [...screen.container.querySelectorAll("button")].find(
      (element) => element.textContent === label,
    );
    expect(found, `button ${label}`).toBeDefined();
    return found!;
  };
  return Object.assign(screen, {
    button,
    click: (label: string) => act(async () => button(label).click()),
    setProjects: (projects: Projects) => screen.rerender(section(projects)),
  });
}

function setup() {
  grants.scopes = new Set(["orchestration:read", "orchestration:operate", "providers:manage"]);
  commands.list.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      sessions: [session],
      nextCursor: null,
      canLoad: true,
      canResume: true,
      canDelete: true,
    },
  });
  commands.import.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { threadId: ThreadId.make("thread-imported"), imported: true },
  });
  commands.delete.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { deleted: true },
  });
  commands.listProviders.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      providers: [
        {
          providerId: "google",
          supported: ["openai"],
          required: false,
          current: { apiType: "openai", baseUrl: "https://api.example.test/v1" },
        },
      ],
    },
  });
  commands.setProvider.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { configured: true },
  });
  commands.disableProvider.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { disabled: true },
  });
  commands.logout.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { loggedOut: true },
  });
  dialogs.confirm.mockReset().mockResolvedValue(true);
}

it("keeps Delete off and Import retryable after a failed history copy", async () => {
  setup();
  commands.import.mockResolvedValueOnce(
    AsyncResult.fail(
      new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "Could not import the ACP session history.",
        threadId: ThreadId.make("thread-history-pending"),
      }),
    ),
  );
  await using screen = await renderSection();
  await screen.click("List sessions");
  await screen.click("Import");
  await expect.element(screen.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Import", exact: true })).toBeEnabled();
});

it.each([true, false])(
  "enables project actions after projects arrive (sessions: %s)",
  async (canList) => {
    setup();
    await using screen = await renderSection({ canList, projects: [] });
    await screen.setProjects([project]);
    const action = screen.getByRole("button", {
      name: canList ? "List sessions" : "List providers",
    });
    await expect.element(action).toBeEnabled();
    if (!canList) {
      await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
    }
    await action.click();
    if (canList) {
      await expect.element(screen.getByText(session.title)).toBeVisible();
      expect(commands.list).toHaveBeenCalledWith({
        environmentId,
        input: { instanceId, projectId },
      });
    } else {
      await expect
        .element(screen.getByRole("textbox", { name: "google base URL" }))
        .toHaveValue("https://api.example.test/v1");
      expect(commands.listProviders).toHaveBeenCalledWith({
        environmentId,
        input: { instanceId, projectId },
      });
    }
  },
);

it.each([true])(
  "preserves a valid selection and clears a removed project's data (sessions: %s)",
  async (canList) => {
    setup();
    const second = { id: ProjectId.make("second"), title: "Second", workspaceRoot: "/second" };
    commands.list.mockResolvedValue({
      _tag: "Success",
      value: { sessions: [session], nextCursor: "page-2" },
    });
    await using screen = await renderSection({ canList, projects: [project, second] });
    await screen.getByRole("combobox").click();
    if (canList) {
      // Keys sent before the popup takes focus only move focus onto the selected option.
      await expect.element(screen.getByRole("option", { name: "Antigravity" })).toHaveFocus();
      await userEvent.keyboard("{ArrowDown}{Enter}");
    } else await screen.getByRole("option", { name: "Second", exact: true }).click();
    await expect
      .element(
        screen.getByRole("combobox", {
          name: canList ? "Project for ACP sessions" : "Project for ACP providers",
        }),
      )
      .toHaveFocus();
    if (canList) await screen.getByRole("button", { name: "List sessions" }).click();
    await screen.getByRole("button", { name: "List providers" }).click();
    await userEvent.fill(
      screen.getByRole("textbox", { name: "google base URL" }),
      "https://draft.test",
    );
    await userEvent.fill(
      screen.getByLabelText("google write-only headers JSON"),
      '{"Secret":"draft"}',
    );

    await screen.setProjects([project, replacement, second]);
    await expect
      .element(
        screen.getByRole("combobox", {
          name: canList ? "Project for ACP sessions" : "Project for ACP providers",
        }),
      )
      .toHaveTextContent("Second");
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .toHaveValue("https://draft.test");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(commands.setProvider).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        instanceId,
        projectId: second.id,
        providerId: "google",
        apiType: "openai",
        baseUrl: "https://draft.test",
        headers: { Secret: "draft" },
      },
    });

    await screen.setProjects([project]);
    await expect.element(screen.getByText(session.title)).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "List providers" }).click();
    expect(commands.listProviders).toHaveBeenLastCalledWith({
      environmentId,
      input: { instanceId, projectId },
    });
    await expect.element(screen.getByLabelText("google write-only headers JSON")).toHaveValue("");
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .toHaveValue("https://api.example.test/v1");

    await screen.setProjects([second, project]);
    await expect
      .element(
        screen.getByRole("combobox", {
          name: canList ? "Project for ACP sessions" : "Project for ACP providers",
        }),
      )
      .toHaveTextContent("Antigravity");
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .toHaveValue("https://api.example.test/v1");

    await screen.setProjects([]);
    await expect.element(screen.getByRole("button", { name: "List providers" })).toBeDisabled();
    await expect
      .element(screen.getByRole("textbox", { name: "google base URL" }))
      .not.toBeInTheDocument();
  },
);

it("does not show OMP key editing for ACP providers", async () => {
  setup();
  await using screen = await renderSection();
  await screen.getByRole("button", { name: "List providers" }).click();
  await expect
    .element(screen.getByRole("textbox", { name: "google base URL" }))
    .toHaveValue("https://api.example.test/v1");
  await expect.element(screen.getByText("Agent providers")).toBeVisible();
  await expect.element(screen.getByLabelText("google API key")).not.toBeInTheDocument();
});

it("edits an OMP provider and sends a key only when one is entered", async () => {
  setup();
  let currentBaseUrl = "https://api.example.test/v1";
  const setCalls: Array<{
    readonly environmentId: unknown;
    readonly input: { readonly baseUrl: string } & Record<string, unknown>;
  }> = [];
  commands.listProviders.mockImplementation(async () => ({
    _tag: "Success",
    value: {
      providers: [
        {
          providerId: "gateway",
          supported: ["openai-completions", "anthropic-messages"],
          required: false,
          current: { apiType: "openai-completions", baseUrl: currentBaseUrl },
          disabled: false,
          hasApiKey: true,
          hasHeaders: true,
        },
      ],
    },
  }));
  commands.setProvider.mockImplementation(
    async (request: {
      readonly environmentId: unknown;
      readonly input: { readonly baseUrl: string } & Record<string, unknown>;
    }) => {
      setCalls.push(request);
      currentBaseUrl = request.input.baseUrl;
      return { _tag: "Success", value: { configured: true } };
    },
  );
  await using screen = await renderSection({
    providerOverride: { driver: ProviderDriverKind.make("ohMyPi") },
  });
  await screen.getByRole("button", { name: "List providers" }).click();
  await expect
    .element(screen.getByRole("textbox", { name: "gateway base URL" }))
    .toHaveValue("https://api.example.test/v1");
  await expect.element(screen.getByText("OMP providers")).toBeVisible();
  await expect.element(screen.getByText("Configured · Key saved · Headers saved")).toBeVisible();
  await expect.element(screen.getByLabelText("gateway API key")).toHaveValue("");

  await userEvent.fill(
    screen.getByRole("textbox", { name: "gateway base URL" }),
    "https://new.example.test/v1",
  );
  await expect
    .element(
      screen.getByText(
        "Changing the base URL removes the saved key and headers unless you enter replacements.",
      ),
    )
    .toBeVisible();
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(setCalls).toHaveLength(1);
  expect(setCalls[0]).toEqual({
    environmentId,
    input: {
      instanceId,
      projectId,
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://new.example.test/v1",
    },
  });
  await expect
    .element(screen.getByRole("textbox", { name: "gateway base URL" }))
    .toHaveValue("https://new.example.test/v1");
  await expect.element(screen.getByLabelText("gateway API key")).toHaveValue("");
  await userEvent.fill(screen.getByLabelText("gateway API key"), "test-new-key");
  await userEvent.fill(
    screen.getByLabelText("gateway write-only headers JSON"),
    '{"X-Team":"platform"}',
  );
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(setCalls).toHaveLength(2);
  expect(setCalls[1]).toEqual({
    environmentId,
    input: {
      instanceId,
      projectId,
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://new.example.test/v1",
      headers: { "X-Team": "platform" },
      apiKey: "test-new-key",
    },
  });
});

it("lists and saves OMP providers without any project", async () => {
  setup();
  commands.listProviders.mockResolvedValue({
    _tag: "Success",
    value: {
      providers: [
        {
          providerId: "gateway",
          supported: ["openai-completions"],
          required: false,
          current: { apiType: "openai-completions", baseUrl: "https://api.example.test/v1" },
          disabled: false,
          hasApiKey: false,
          hasHeaders: false,
        },
      ],
    },
  });
  await using screen = await renderSection({
    projects: [],
    providerOverride: { driver: ProviderDriverKind.make("ohMyPi") },
  });
  const listButton = screen.getByRole("button", { name: "List providers" });
  await expect.element(listButton).toBeEnabled();
  await listButton.click();
  expect(commands.listProviders).toHaveBeenLastCalledWith({
    environmentId,
    input: { instanceId },
  });
  await userEvent.fill(
    screen.getByRole("textbox", { name: "gateway base URL" }),
    "https://new.example.test/v1",
  );
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(commands.setProvider).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      instanceId,
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://new.example.test/v1",
    },
  });
});

it.each([1280, 375])("adds a new OMP provider when none are configured at %ipx", async (width) => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(width, 800);
  setup();
  let added = false;
  const enteredKey = "fictitious-value";
  commands.listProviders.mockImplementation(async () => ({
    _tag: "Success",
    value: {
      providers: added
        ? [
            {
              providerId: "gateway",
              supported: ["openai-completions"],
              required: false,
              current: { apiType: "openai-completions", baseUrl: "https://api.example.test/v1" },
              disabled: false,
              hasApiKey: true,
              hasHeaders: false,
            },
          ]
        : [],
    },
  }));
  commands.setProvider.mockImplementation(async () => {
    added = true;
    return { _tag: "Success", value: { configured: true } };
  });
  await using screen = await renderSection({
    projects: [],
    providerOverride: { driver: ProviderDriverKind.make("ohMyPi") },
  });
  await screen.getByRole("button", { name: "List providers" }).click();
  await screen.getByRole("button", { name: "Add provider", exact: true }).click();
  await userEvent.fill(screen.getByLabelText("New OMP provider ID"), "gateway");
  if (width >= 768) {
    const protocol = screen.getByLabelText("New OMP provider protocol").element();
    expect(protocol.clientWidth).toBeGreaterThan(170);
  }
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width + 1);
  await userEvent.fill(
    screen.getByLabelText("New OMP provider base URL"),
    "https://api.example.test/v1",
  );
  await userEvent.fill(screen.getByLabelText("New OMP provider API key"), enteredKey);
  await screen.getByRole("button", { name: "Save new provider" }).click();
  expect(commands.setProvider).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      instanceId,
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://api.example.test/v1",
      apiKey: enteredKey,
    },
  });
  await expect
    .element(screen.getByRole("textbox", { name: "gateway base URL" }))
    .toHaveValue("https://api.example.test/v1");
  await expect.element(screen.getByText("Configured · Key saved")).toBeVisible();
});

it.each(["https://api.example.test/v1", ""])(
  "disables and re-enables OMP without resending secrets (URL %s)",
  async (baseUrl) => {
    setup();
    let disabled = false;
    commands.listProviders.mockImplementation(async () => ({
      _tag: "Success",
      value: {
        providers: [
          {
            providerId: "gateway",
            supported: ["openai-completions"],
            required: false,
            current: { apiType: "openai-completions", baseUrl },
            disabled,
            hasApiKey: true,
            hasHeaders: false,
          },
        ],
      },
    }));
    commands.disableProvider.mockImplementation(async () => {
      disabled = true;
      return { _tag: "Success", value: { disabled: true } };
    });
    commands.setProvider.mockImplementation(async () => {
      disabled = false;
      return { _tag: "Success", value: { configured: true } };
    });
    await using screen = await renderSection({
      providerOverride: { driver: ProviderDriverKind.make("ohMyPi") },
    });
    await screen.getByRole("button", { name: "List providers" }).click();
    await expect.element(screen.getByText("Configured · Key saved")).toBeVisible();
    await screen.getByRole("button", { name: "Disable", exact: true }).click();
    expect(dialogs.confirm).toHaveBeenCalledTimes(1);
    expect(String(dialogs.confirm.mock.calls[0]?.[0])).toContain('Disable OMP provider "gateway"?');
    expect(commands.disableProvider).toHaveBeenLastCalledWith({
      environmentId,
      input: { instanceId, projectId, providerId: "gateway" },
    });
    await expect.element(screen.getByText("Disabled · Key saved")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Enable", exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Disable", exact: true }))
      .not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Enable", exact: true }).click();
    expect(commands.setProvider).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        instanceId,
        projectId,
        providerId: "gateway",
        apiType: "openai-completions",
        baseUrl,
      },
    });
    await expect.element(screen.getByText("Configured · Key saved")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Disable", exact: true }))
      .toBeVisible();
  },
);

it("clears a saved OMP API key without changing the base URL, or keeps it when toggled back or replaced", async () => {
  setup();
  commands.listProviders.mockResolvedValue({
    _tag: "Success",
    value: {
      providers: [
        {
          providerId: "gateway",
          supported: ["openai-completions"],
          required: false,
          current: { apiType: "openai-completions", baseUrl: "https://api.example.test/v1" },
          disabled: false,
          hasApiKey: true,
          hasHeaders: false,
        },
      ],
    },
  });
  await using screen = await renderSection({
    projects: [],
    providerOverride: { driver: ProviderDriverKind.make("ohMyPi") },
  });
  await screen.getByRole("button", { name: "List providers" }).click();
  await screen.getByRole("button", { name: "Clear key", exact: true }).click();
  await expect.element(screen.getByPlaceholder("Saved key will be removed on save")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Keep key", exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(commands.setProvider).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      instanceId,
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://api.example.test/v1",
      apiKey: "",
    },
  });

  await screen.getByRole("button", { name: "Clear key", exact: true }).click();
  await screen.getByRole("button", { name: "Keep key", exact: true }).click();
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(commands.setProvider).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      instanceId,
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://api.example.test/v1",
    },
  });

  await screen.getByRole("button", { name: "Clear key", exact: true }).click();
  await userEvent.fill(screen.getByLabelText("gateway API key"), "replacement-value");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(commands.setProvider).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      instanceId,
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://api.example.test/v1",
      apiKey: "replacement-value",
    },
  });
});
