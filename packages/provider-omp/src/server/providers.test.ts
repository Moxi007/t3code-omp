import { assert, it } from "@effect/vitest";
import * as Harness from "@t3tools/provider-testing/adapterHarness";
import { parseDocument } from "@t3tools/shared/schemaYaml";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { makeOmpProviders } from "./providers.ts";
import { makeOmpSessions } from "./sessions.ts";

const asRecord = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

const EXISTING_KEY = "key-existing";
const NEW_KEY = "key-new";
const OLD_HEADER = "old-header-value";

const agentPaths = (path: typeof Path.Path.Service, home: string) => {
  const agent = path.join(home, ".omp", "agent");
  return {
    agent,
    models: path.join(agent, "models.yml"),
    modelsYaml: path.join(agent, "models.yaml"),
    config: path.join(agent, "config.yml"),
  };
};

const readYaml = (source: string) => asRecord(parseDocument(source).toJS());

const setup = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const files = agentPaths(path, home);
    yield* fs.makeDirectory(files.agent, { recursive: true });
    const environment = { HOME: home, USERPROFILE: home };
    const providers = yield* makeOmpProviders(environment);
    return { fs, home, files, environment, providers };
  });

it.effect("lists providers without exposing secrets and reports disabled state", () =>
  Effect.gen(function* () {
    const { fs, files, providers } = yield* setup();
    yield* fs.writeFileString(
      files.models,
      `# user providers
fallbackImageCountBudget: 40
providers:
  gateway:
    baseUrl: https://api.example.test/v1
    api: openai-completions
    apiKey: ${EXISTING_KEY}
    headers:
      X-Team: platform
    models:
      - id: model-a
        name: Model A
  local:
    baseUrl: http://127.0.0.1:4000/v1
    auth: none
`,
    );
    yield* fs.writeFileString(
      files.config,
      `# user settings
theme:
  dark: titanium
disabledProviders:
  - local
  - path: ~/private
    providers:
      - gateway
`,
    );

    const listed = yield* providers.listProviders("/workspace/project");
    assert.deepEqual(
      listed.providers.map((entry) => ({
        providerId: entry.providerId,
        apiType: entry.current?.apiType,
        baseUrl: entry.current?.baseUrl,
        disabled: entry.disabled,
        hasApiKey: entry.hasApiKey,
        hasHeaders: entry.hasHeaders,
        required: entry.required,
      })),
      [
        {
          providerId: "gateway",
          apiType: "openai-completions",
          baseUrl: "https://api.example.test/v1",
          disabled: false,
          hasApiKey: true,
          hasHeaders: true,
          required: false,
        },
        {
          providerId: "local",
          apiType: "openai-completions",
          baseUrl: "http://127.0.0.1:4000/v1",
          disabled: true,
          hasApiKey: false,
          hasHeaders: false,
          required: false,
        },
      ],
    );
    assert.include(listed.providers[0]!.supported, "openai-completions");
    assert.notInclude(JSON.stringify(listed), EXISTING_KEY);
    assert.notInclude(JSON.stringify(listed), "platform");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("preserves unrelated fields and secrets when only protocol changes", () =>
  Effect.gen(function* () {
    const { fs, files, providers } = yield* setup();
    yield* fs.writeFileString(
      files.models,
      `# keep this comment
providerIcons:
  gateway: provider:openai
providers:
  gateway:
    baseUrl: https://api.example.test/v1
    api: openai-completions
    apiKey: ${EXISTING_KEY}
    headers:
      X-Team: platform
    compat:
      supportsStore: true
    models:
      - id: model-a
        name: Model A
`,
    );

    yield* providers.setProvider({
      cwd: "/workspace/project",
      providerId: "gateway",
      apiType: "anthropic-messages",
      baseUrl: "https://api.example.test/v1",
    });

    const text = yield* fs.readFileString(files.models);
    assert.include(text, "# keep this comment");
    const parsed = readYaml(text);
    assert.deepEqual(parsed.providerIcons, { gateway: "provider:openai" });
    const gateway = asRecord(asRecord(parsed.providers).gateway);
    assert.equal(gateway.api, "anthropic-messages");
    assert.equal(gateway.baseUrl, "https://api.example.test/v1");
    assert.equal(gateway.apiKey, EXISTING_KEY);
    assert.deepEqual(gateway.headers, { "X-Team": "platform" });
    assert.deepEqual(gateway.compat, { supportsStore: true });
    assert.deepEqual(gateway.models, [{ id: "model-a", name: "Model A" }]);
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("keeps private URLs out of the listing and secrets out of linked files", () =>
  Effect.gen(function* () {
    const { fs, home, files, providers } = yield* setup();
    const input = {
      cwd: home,
      providerId: "gateway",
      baseUrl: "https://api.example.test",
      apiType: "openai-completions",
      apiKey: NEW_KEY,
    };
    yield* fs.writeFileString(
      files.models,
      "providers:\n  hidden:\n    baseUrl: https://example.test/?key=private\n",
    );
    assert.deepEqual((yield* providers.listProviders(home)).providers, []);
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* fs.chmod(files.models, 0o644);
    yield* providers.setProvider(input);
    assert.equal((yield* fs.stat(files.models)).mode & 0o777, 0o600);
    const external = home + "/external.yml";
    yield* fs.writeFileString(external, "providers: {}\n");
    yield* fs.remove(files.models);
    yield* fs.symlink(external, files.models);
    assert.isTrue(yield* Effect.isFailure(providers.setProvider(input)));
    assert.equal(yield* fs.readFileString(external), "providers: {}\n");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "handles null YAML documents and re-enables an inherited endpoint without changing its key or model-level protocol",
  () =>
    Effect.gen(function* () {
      const { fs, home, files, providers } = yield* setup();
      yield* fs.writeFileString(files.models, "~\n");
      yield* fs.writeFileString(files.config, "null\n");
      yield* providers.setProvider({
        cwd: home,
        providerId: "gateway",
        baseUrl: "https://api.example.test",
        apiType: "openai-completions",
      });
      const entry = { cwd: home, providerId: "gateway" };
      yield* providers.disableProvider(entry);
      const inherited =
        "providers:\n  gateway:\n    apiKey: EXISTING\n    models:\n      - id: local\n        api: custom-api\n";
      yield* fs.writeFileString(files.models, inherited);
      const previous = (yield* providers.listProviders(home)).providers[0]!;
      assert.isTrue(previous.disabled);
      yield* providers.setProvider({ ...entry, baseUrl: "", apiType: previous.current!.apiType });
      assert.isFalse((yield* providers.listProviders(home)).providers[0]!.disabled);
      assert.equal(yield* fs.readFileString(files.models), inherited);
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("never carries a saved key or headers to a changed base URL", () =>
  Effect.gen(function* () {
    const { fs, files, providers } = yield* setup();
    yield* fs.writeFileString(
      files.models,
      `providers:
  gateway:
    baseUrl: https://old.example.test/v1
    api: openai-completions
    apiKey: ${EXISTING_KEY}
    headers:
      Authorization: ${OLD_HEADER}
    compat:
      supportsStore: true
    models:
      - id: model-a
`,
    );

    yield* providers.setProvider({
      cwd: "/workspace/project",
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://new.example.test/v1",
    });

    let gateway = asRecord(
      asRecord(readYaml(yield* fs.readFileString(files.models)).providers).gateway,
    );
    assert.equal(gateway.baseUrl, "https://new.example.test/v1");
    assert.isFalse("apiKey" in gateway);
    assert.isFalse("headers" in gateway);
    assert.deepEqual(gateway.compat, { supportsStore: true });
    assert.deepEqual(gateway.models, [{ id: "model-a" }]);

    yield* providers.setProvider({
      cwd: "/workspace/project",
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://new.example.test/v1",
      apiKey: NEW_KEY,
      headers: { "X-Team": "platform" },
    });
    gateway = asRecord(
      asRecord(readYaml(yield* fs.readFileString(files.models)).providers).gateway,
    );
    assert.equal(gateway.apiKey, NEW_KEY);
    assert.deepEqual(gateway.headers, { "X-Team": "platform" });
    assert.equal(gateway.baseUrl, "https://new.example.test/v1");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("creates a provider, re-enables it, and clears keys and headers explicitly", () =>
  Effect.gen(function* () {
    const { fs, files, providers } = yield* setup();
    yield* fs.writeFileString(
      files.config,
      `# keep settings
theme:
  dark: titanium
disabledProviders:
  - gateway
  - other
`,
    );

    yield* providers.setProvider({
      cwd: "/workspace/project",
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://api.example.test/v1",
      apiKey: NEW_KEY,
      headers: { "X-Team": "platform" },
    });

    let models = readYaml(yield* fs.readFileString(files.models));
    let gateway = asRecord(asRecord(models.providers).gateway);
    assert.equal(gateway.baseUrl, "https://api.example.test/v1");
    assert.equal(gateway.api, "openai-completions");
    assert.equal(gateway.apiKey, NEW_KEY);
    assert.deepEqual(gateway.headers, { "X-Team": "platform" });
    const configText = yield* fs.readFileString(files.config);
    assert.include(configText, "# keep settings");
    assert.deepEqual(readYaml(configText).disabledProviders, ["other"]);

    yield* providers.setProvider({
      cwd: "/workspace/project",
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://api.example.test/v1",
      apiKey: "",
      headers: {},
    });
    models = readYaml(yield* fs.readFileString(files.models));
    gateway = asRecord(asRecord(models.providers).gateway);
    assert.isFalse("apiKey" in gateway);
    assert.isFalse("headers" in gateway);
    assert.equal(gateway.baseUrl, "https://api.example.test/v1");
    assert.deepEqual(readYaml(yield* fs.readFileString(files.config)).theme, { dark: "titanium" });
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("uses an existing models.yaml and treats missing files as empty", () =>
  Effect.gen(function* () {
    const { fs, files, providers } = yield* setup();
    assert.deepEqual((yield* providers.listProviders("/workspace/project")).providers, []);

    yield* fs.writeFileString(
      files.modelsYaml,
      `providers:
  gateway:
    baseUrl: https://api.example.test/v1
    api: openai-completions
`,
    );
    yield* providers.setProvider({
      cwd: "/workspace/project",
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://api.example.test/v2",
    });
    assert.isFalse(yield* fs.exists(files.models));
    const parsed = readYaml(yield* fs.readFileString(files.modelsYaml));
    assert.equal(
      asRecord(asRecord(parsed.providers).gateway).baseUrl,
      "https://api.example.test/v2",
    );
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("rejects invalid updates without modifying existing files", () =>
  Effect.gen(function* () {
    const { fs, files, providers } = yield* setup();
    const valid = `providers:
  gateway:
    baseUrl: https://api.example.test/v1
    api: openai-completions
    apiKey: ${EXISTING_KEY}
`;
    yield* fs.writeFileString(files.models, valid);
    const invalidCases = [
      {
        providerId: "gateway",
        apiType: "openai-completions",
        baseUrl: "https://api.example.test/v1?token=private",
      },
      {
        providerId: "gateway",
        apiType: "openai-completions",
        baseUrl: "https://api.example.test/v1",
        apiKey: "!command",
      },
      {
        providerId: "gateway",
        apiType: "openai-completions",
        baseUrl: "https://api.example.test/v1",
        headers: { Authorization: "!command" },
      },
      { providerId: "gateway", apiType: "openai-completions", baseUrl: "ftp://example.test" },
      {
        providerId: "gateway",
        apiType: "openai-completions",
        baseUrl: ["https://", "user", ":", "secret", "@example.test/v1"].join(""),
      },
      { providerId: "gateway", apiType: "unsupported-api", baseUrl: "https://api.example.test/v1" },
      {
        providerId: "__proto__",
        apiType: "openai-completions",
        baseUrl: "https://api.example.test/v1",
      },
    ];
    for (const input of invalidCases) {
      const exit = yield* Effect.exit(
        providers.setProvider({ cwd: "/workspace/project", ...input }),
      );
      assert.isTrue(Exit.isFailure(exit));
    }
    assert.equal(yield* fs.readFileString(files.models), valid);
    assert.isFalse(yield* fs.exists(files.config));

    yield* fs.writeFileString(files.models, "providers: [unterminated\n");
    const broken = yield* fs.readFileString(files.models);
    assert.isTrue(
      Exit.isFailure(yield* Effect.exit(providers.listProviders("/workspace/project"))),
    );
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          providers.setProvider({
            cwd: "/workspace/project",
            providerId: "gateway",
            apiType: "openai-completions",
            baseUrl: "https://api.example.test/v1",
          }),
        ),
      ),
    );
    assert.equal(yield* fs.readFileString(files.models), broken);
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "disables a provider in config.yml without touching models.yml or unrelated settings",
  () =>
    Effect.gen(function* () {
      const { fs, files, providers } = yield* setup();
      const modelsText = `providers:
  gateway:
    baseUrl: https://api.example.test/v1
    api: openai-completions
    apiKey: ${EXISTING_KEY}
`;
      yield* fs.writeFileString(files.models, modelsText);
      yield* fs.writeFileString(
        files.config,
        `# keep comment
theme:
  dark: titanium
disabledProviders:
  - other
  - path: ~/private
    providers:
      - gateway
`,
      );

      yield* providers.disableProvider({ cwd: "/workspace/project", providerId: "gateway" });
      assert.equal(yield* fs.readFileString(files.models), modelsText);
      const configText = yield* fs.readFileString(files.config);
      assert.include(configText, "# keep comment");
      const config = readYaml(configText);
      assert.deepEqual(config.theme, { dark: "titanium" });
      assert.deepEqual(config.disabledProviders, [
        "other",
        { path: "~/private", providers: ["gateway"] },
        "gateway",
      ]);
      const listed = yield* providers.listProviders("/workspace/project");
      assert.isTrue(listed.providers[0]?.disabled);

      yield* providers.setProvider({
        cwd: "/workspace/project",
        providerId: "gateway",
        apiType: "openai-completions",
        baseUrl: "https://api.example.test/v1",
      });
      const reenabled = readYaml(yield* fs.readFileString(files.config));
      assert.deepEqual(reenabled.disabledProviders, [
        "other",
        { path: "~/private", providers: ["gateway"] },
      ]);
      const models = readYaml(yield* fs.readFileString(files.models));
      assert.equal(asRecord(asRecord(models.providers).gateway).apiKey, EXISTING_KEY);

      const unknown = yield* Effect.exit(
        providers.disableProvider({ cwd: "/workspace/project", providerId: "missing" }),
      );
      assert.isTrue(Exit.isFailure(unknown));
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("refuses legacy JSON configs and malformed config layers without writing", () =>
  Effect.gen(function* () {
    const { fs, files, providers } = yield* setup();
    const legacyModels = '{"providers":{"gateway":{"baseUrl":"https://api.example.test/v1"}}}';
    yield* fs.writeFileString(`${files.agent}/models.json`, legacyModels);
    assert.isTrue(
      Exit.isFailure(yield* Effect.exit(providers.listProviders("/workspace/project"))),
    );
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          providers.setProvider({
            cwd: "/workspace/project",
            providerId: "gateway",
            apiType: "openai-completions",
            baseUrl: "https://api.example.test/v1",
          }),
        ),
      ),
    );
    assert.equal(yield* fs.readFileString(`${files.agent}/models.json`), legacyModels);
    assert.isFalse(yield* fs.exists(files.models));
    yield* fs.remove(`${files.agent}/models.json`);

    const valid = `providers:
  gateway:
    baseUrl: https://api.example.test/v1
    api: openai-completions
`;
    yield* fs.writeFileString(files.models, valid);
    yield* fs.writeFileString(files.config, "disabledProviders: not-a-list\n");
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          providers.setProvider({
            cwd: "/workspace/project",
            providerId: "gateway",
            apiType: "openai-completions",
            baseUrl: "https://api.example.test/v2",
          }),
        ),
      ),
    );
    assert.equal(yield* fs.readFileString(files.models), valid);
    assert.equal(yield* fs.readFileString(files.config), "disabledProviders: not-a-list\n");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("sessions expose provider management and refresh the snapshot after changes", () =>
  Effect.gen(function* () {
    const { fs, files, environment } = yield* setup();
    let changes = 0;
    const sessions = yield* makeOmpSessions(environment, {
      onChanged: Effect.sync(() => {
        changes += 1;
      }),
    });
    const input = {
      cwd: "/workspace/project",
      providerId: "gateway",
      apiType: "openai-completions",
      baseUrl: "https://api.example.test/v1",
      apiKey: NEW_KEY,
    };
    yield* sessions.setProvider(input);
    assert.equal(changes, 1);
    yield* sessions.disableProvider({ cwd: input.cwd, providerId: "gateway" });
    assert.equal(changes, 2);
    const listed = yield* sessions.listProviders(input.cwd);
    assert.equal(listed.providers[0]?.providerId, "gateway");
    assert.equal(listed.providers[0]?.disabled, true);
    assert.isTrue(yield* fs.exists(files.config));
  }).pipe(Effect.provide(Harness.testLayer())),
);
