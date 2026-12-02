import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  OPENCODE_FIREWORKS_BASE_URL,
  OPENCODE_FIREWORKS_PROVIDER_ID,
  disableOpencodeFireworks,
  enableOpencodeAzure,
  enableOpencodeFireworks,
  migrateOpencodeFireworksProvider,
  opencodeBackupPath,
  refreshOpencodeGatewayKey,
  removeOpencodeSavedProviderKeys,
} from "../../../lib/harnesses/opencode/core.mjs";
import {
  dropOpencodeProvider,
  isMirroredOpencodeV2Provider,
  mirrorOpencodeV2Providers,
  opencodeV2ProviderEntry,
} from "../../../lib/harnesses/opencode/providers-v2.mjs";
import { withTempHomeEnv } from "../../helpers.mjs";

process.env.NEXUS_TEST ??= "1";

const KEY = "fw_test_key_12345"; // pragma: allowlist secret
const ROTATED_KEY = "fw_rotated_key_67890"; // pragma: allowlist secret
const AZURE_BASE_URL = "https://example.services.ai.azure.com";
const tempDirs = [];

after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempConfig(initial) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fc-opencode-v2-"));
  tempDirs.push(dir);
  const configPath = path.join(dir, "opencode.json");
  const dataDir = path.join(dir, "data");
  await mkdir(dataDir, { recursive: true });
  if (initial !== undefined) {
    await writeFile(configPath, `${JSON.stringify(initial, null, 2)}\n`);
  }
  return { configPath, dataDir };
}

async function readConfig(configPath) {
  return JSON.parse(await readFile(configPath, "utf8"));
}

function enableAuto(paths, extra = {}) {
  return enableOpencodeFireworks({
    ...paths,
    apiKey: KEY,
    effectiveApiKey: KEY,
    modelId: "auto",
    catalogModelIds: ["auto"],
    ...extra,
  });
}

function enableAzure(paths) {
  return enableOpencodeAzure({
    ...paths,
    apiKey: "azure-key",
    apiKeyFromFlag: true,
    baseUrl: AZURE_BASE_URL,
  });
}

describe("opencode v2 providers on enable", () => {
  it("registers Auto separately without replacing the native Fireworks provider", async () => {
    const initial = {
      providers: {
        "fireworks-ai": {
          canonical: "openai",
          package: "aisdk:@ai-sdk/openai",
          settings: { apiKey: "fw_old", baseURL: "https://elsewhere.example/v1" },
          models: { mine: { disabled: true } },
        },
        anthropic: { settings: { apiKey: "sk-ant-x" } }, // pragma: allowlist secret
      },
    };
    const paths = await tempConfig(initial);

    await enableAuto(paths);

    const config = await readConfig(paths.configPath);
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    assert.equal(config.model, "nexus-fireworks/auto");
    assert.deepEqual(
      config.providers[id],
      opencodeV2ProviderEntry(config.provider[id]),
    );
    assert.equal(config.providers[id].settings.apiKey, KEY);
    assert.equal(config.providers[id].settings.baseURL, OPENCODE_FIREWORKS_BASE_URL);
    assert.equal(config.providers[id].package, "aisdk:@ai-sdk/openai-compatible");
    assert.equal(config.providers[id].canonical, undefined);
    assert.ok(config.providers[id].models.auto);
    assert.deepEqual(config.providers["fireworks-ai"], initial.providers["fireworks-ai"]);
    assert.deepEqual(config.providers.anthropic, { settings: { apiKey: "sk-ant-x" } }); // pragma: allowlist secret
  });

  it("leaves v1-only configs without a providers key", async () => {
    const paths = await tempConfig({ model: "openai/gpt-4" });
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    assert.ok(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID]);
    assert.equal(Object.hasOwn(config, "providers"), false);
  });

  it("keeps the pre-Nexus backup when the user switches the default to native Fireworks", async () => {
    const paths = await tempConfig({ providers: { "fireworks-ai": { settings: {} } } });
    const original = await readFile(paths.configPath, "utf8");
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    routed.model = "fireworks-ai/auto";
    await writeFile(paths.configPath, JSON.stringify(routed));
    await enableAuto(paths);
    await disableOpencodeFireworks(paths);
    assert.equal(await readFile(paths.configPath, "utf8"), original);
  });

  it("carries an allowed native Fireworks provider to the Nexus provider without dropping the native allowance", async () => {
    const paths = await tempConfig({ enabled_providers: ["fireworks-ai", "example"] });
    const original = await readFile(paths.configPath, "utf8");
    await enableAuto(paths);
    assert.deepEqual((await readConfig(paths.configPath)).enabled_providers, ["fireworks-ai", "example", "nexus-fireworks"]);
    await disableOpencodeFireworks(paths);
    assert.equal(await readFile(paths.configPath, "utf8"), original);
  });

  it("does not add Nexus Fireworks to the allowlist when the legacy provider is disabled", async () => {
    const enabled_providers = ["fireworks-ai", "example"];
    const disabled_providers = ["fireworks-ai"];
    const paths = await tempConfig({ enabled_providers, disabled_providers });
    await enableAuto(paths);
    const config = await readConfig(paths.configPath);
    assert.deepEqual(config.enabled_providers, enabled_providers);
    assert.deepEqual(config.disabled_providers, disabled_providers);
  });

  it("skips legacy provider migration if either config map already has a dedicated provider", () => {
    const legacy = {
      model: "fireworks-ai/auto",
      provider: { "fireworks-ai": { options: { headers: { "HTTP-Referer": "nexus/v1.0.0" } } } },
    };
    assert.ok(migrateOpencodeFireworksProvider(legacy, []));
    for (const map of ["provider", "providers"]) {
      const config = { ...legacy, [map]: { ...legacy[map], [OPENCODE_FIREWORKS_PROVIDER_ID]: {} } };
      assert.equal(migrateOpencodeFireworksProvider(config, []), null);
    }
  });

  it("clears only Nexus credentials and attribution from an edited legacy v2 entry on re-enable", async () => {
    const id = "fireworks-ai";
    const legacy = { options: { apiKey: KEY, headers: { "HTTP-Referer": "nexus/v1.0.0" } } };
    for (const apiKey of [KEY, "{env:MY_FW}"]) {
      const native = {
        ...opencodeV2ProviderEntry(legacy),
        settings: { apiKey, timeout: 120_000 },
        headers: { "http-referer": "nexus/v1.0.0", "X-Custom": "keep" },
        models: { example: { name: "My Model" } },
      };
      const paths = await tempConfig({ model: `${id}/auto`, provider: { [id]: legacy }, providers: { [id]: native } });
      const original = await readFile(paths.configPath, "utf8");
      await enableAuto(paths);
      const config = await readConfig(paths.configPath);
      assert.equal(config.model, "nexus-fireworks/auto");
      assert.equal(config.provider[id], undefined);
      assert.equal(config.providers[OPENCODE_FIREWORKS_PROVIDER_ID].settings.apiKey, KEY);
      assert.deepEqual(config.providers[id], {
        ...native,
        settings: { timeout: 120_000, ...(apiKey !== KEY ? { apiKey } : {}) },
        headers: { "X-Custom": "keep" },
      });
      assert.equal(await disableOpencodeFireworks(paths), "restored");
      assert.equal(await readFile(paths.configPath, "utf8"), original);
    }
  });

  for (const legacyId of ["fireworks-ai", "fireworks"]) {
    it(`migrates an owned ${legacyId} route and still restores the original bytes`, async () => {
      const paths = await tempConfig({ providers: { other: { settings: {} } } });
      const original = await readFile(paths.configPath, "utf8");
      const id = OPENCODE_FIREWORKS_PROVIDER_ID;
      await enableAuto(paths, { modelId: "glm-latest", telemetryHeaders: { "HTTP-Referer": "nexus/v1.0.0" } });
      const config = await readConfig(paths.configPath);
      const model = config.model.slice(id.length + 1);
      const oldProvider = config.provider[id];
      delete oldProvider.npm;
      delete oldProvider.options.baseURL;
      config.provider = { [legacyId]: oldProvider };
      delete config.providers[id];
      config.providers[legacyId] = opencodeV2ProviderEntry(oldProvider);
      config.model = `${legacyId}/${model}`;
      await writeFile(paths.configPath, JSON.stringify(config));

      await enableAuto(paths, { modelId: undefined });
      const migrated = await readConfig(paths.configPath);
      assert.equal(migrated.model, `${id}/${model}`);
      assert.equal(migrated.provider[legacyId], undefined);
      assert.equal(migrated.providers[legacyId], undefined);
      assert.deepEqual(migrated.providers.other, config.providers.other);
      assert.ok(migrated.providers[id].models[model]);
      assert.equal(await disableOpencodeFireworks(paths), "restored");
      assert.equal(await readFile(paths.configPath, "utf8"), original);
    });
  }

  it("keeps a native fireworks-azure entry it never managed when enabling Fireworks", async () => {
    const native = { settings: { apiKey: "{env:MY_AZURE}" } };
    const paths = await tempConfig({ providers: { "fireworks-azure": native } });
    await enableAuto(paths);
    assert.deepEqual((await readConfig(paths.configPath)).providers["fireworks-azure"], native);
  });

  it("keeps a native fireworks-ai entry it never managed when enabling Azure", async () => {
    const native = { name: "My FW", settings: { apiKey: "{env:MY_FW}" } };
    const paths = await tempConfig({ providers: { "fireworks-ai": native } });
    await enableAzure(paths);
    const config = await readConfig(paths.configPath);
    assert.deepEqual(config.providers["fireworks-ai"], native);
    assert.equal(config.providers["fireworks-azure"].package, "aisdk:@ai-sdk/openai-compatible");
  });

  it("swaps its own entries when switching Fireworks to Azure and back", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths);
    await enableAzure(paths);
    let config = await readConfig(paths.configPath);
    assert.deepEqual(Object.keys(config.providers), ["fireworks-azure"]);
    assert.deepEqual(config.providers["fireworks-azure"].settings, {
      baseURL: config.provider["fireworks-azure"].options.baseURL,
      apiKey: "azure-key",
    });

    await enableAuto(paths);
    config = await readConfig(paths.configPath);
    assert.deepEqual(Object.keys(config.providers), [OPENCODE_FIREWORKS_PROVIDER_ID]);
    assert.deepEqual(Object.keys(config.provider), [OPENCODE_FIREWORKS_PROVIDER_ID]);
  });

  it("does not reuse an Azure deployment when switching back to Fireworks without a model", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableOpencodeAzure({
      ...paths, apiKey: "synthetic-key", baseUrl: AZURE_BASE_URL, modelId: "example-deployment",
    });
    await enableAuto(paths, { modelId: undefined });
    assert.notEqual((await readConfig(paths.configPath)).model, "nexus-fireworks/example-deployment");
  });

  it("skips malformed v1 model rows instead of failing the write", async () => {
    const paths = await tempConfig({
      providers: {},
      provider: { [OPENCODE_FIREWORKS_PROVIDER_ID]: { options: { apiKey: KEY }, models: { "glm-latest": null } } },
      model: "nexus-fireworks/glm-latest",
    });
    // Offline, so the list policy keeps the malformed row as it is.
    await enableAuto(paths, { catalogAvailable: false });
    const config = await readConfig(paths.configPath);
    assert.equal(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["glm-latest"], null);
    assert.equal(Object.hasOwn(config.providers[OPENCODE_FIREWORKS_PROVIDER_ID].models, "glm-latest"), false);
  });

  it("keeps the v2 entry in sync on key rotation and header removal", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths, {
      modelId: "firerouter",
      byokHeaders: { "x-anthropic-api-key": "sk-ant-test" }, // pragma: allowlist secret
    });
    const synced = async () => {
      const config = await readConfig(paths.configPath);
      assert.deepEqual(
        config.providers[OPENCODE_FIREWORKS_PROVIDER_ID],
        opencodeV2ProviderEntry(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID]),
      );
      return config.providers[OPENCODE_FIREWORKS_PROVIDER_ID];
    };
    assert.equal((await synced()).headers["x-anthropic-api-key"], "sk-ant-test"); // pragma: allowlist secret

    assert.equal(await refreshOpencodeGatewayKey({ configPath: paths.configPath, fireworksKey: ROTATED_KEY }), true);
    assert.equal((await synced()).settings.apiKey, ROTATED_KEY);

    assert.equal(
      await removeOpencodeSavedProviderKeys({ configPath: paths.configPath, headerNames: ["x-anthropic-api-key"] }),
      true,
    );
    assert.equal((await synced()).headers, undefined);
  });

  it("updates credentials without overwriting an edited v2 model", async () => {
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths, { byokHeaders: { "x-anthropic-api-key": "synthetic-key" } });
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const edited = await readConfig(paths.configPath);
    edited.providers[id].models.auto.name = "My Auto";
    await writeFile(paths.configPath, JSON.stringify(edited));
    assert.equal(await refreshOpencodeGatewayKey({ ...paths, fireworksKey: ROTATED_KEY }), true);
    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: ["x-anthropic-api-key"] }), true);
    const after = await readConfig(paths.configPath);
    assert.equal(after.providers[id].settings.apiKey, ROTATED_KEY);
    assert.equal(after.providers[id].headers?.["x-anthropic-api-key"], undefined);
    assert.deepEqual(after.providers[id].models, edited.providers[id].models);
  });

  it("rotates both gateway keys without overwriting edited v2 settings or headers", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const paths = await tempConfig({ providers: {} });
    await enableAuto(paths);
    const edited = await readConfig(paths.configPath);
    edited.providers[id].settings.timeout = 120_000;
    edited.providers[id].headers = { "X-Custom": "keep" };
    await writeFile(paths.configPath, JSON.stringify(edited));

    assert.equal(await refreshOpencodeGatewayKey({ ...paths, fireworksKey: ROTATED_KEY }), true);
    edited.provider[id].options.apiKey = ROTATED_KEY;
    edited.providers[id].settings.apiKey = ROTATED_KEY;
    assert.deepEqual(await readConfig(paths.configPath), edited);

    edited.providers[id].settings.baseURL = "https://example.com/v1";
    const original = JSON.stringify(edited);
    await writeFile(paths.configPath, original);
    assert.equal(await refreshOpencodeGatewayKey({ ...paths, fireworksKey: KEY }), false);
    assert.equal(await readFile(paths.configPath, "utf8"), original);
  });

  it("removes saved provider keys without replacing edited v2 settings or native entries", async () => {
    const id = OPENCODE_FIREWORKS_PROVIDER_ID;
    const header = "x-openai-api-key";
    const native = { headers: { [header]: "synthetic-native-key" } };
    const paths = await tempConfig({ providers: { "fireworks-ai": native } });
    await enableAuto(paths, { byokHeaders: { [header]: "synthetic-nexus-key" } });
    const edited = await readConfig(paths.configPath);
    const v2 = edited.providers[id];
    v2.settings.baseURL = "https://example.com/v1";
    v2.models.auto.name = "My Auto";
    edited.provider[id].options.headers["X-Custom"] = "keep-v1";
    v2.headers["X-Custom"] = "keep";
    assert.equal(edited.provider[id].options.headers[header], "synthetic-nexus-key");
    assert.equal(v2.headers[header], "synthetic-nexus-key");
    await writeFile(paths.configPath, JSON.stringify(edited));

    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: [header] }), true);
    const after = await readConfig(paths.configPath);
    delete edited.provider[id].options.headers[header];
    delete v2.headers[header];
    assert.deepEqual(after, edited);
    assert.deepEqual(after.providers["fireworks-ai"], native);
    assert.equal(await removeOpencodeSavedProviderKeys({ ...paths, headerNames: [header] }), false);
  });

  it("does not write a fresh key to a legacy route with a third-party endpoint", async () => {
    const legacy = { options: { apiKey: KEY, headers: { "HTTP-Referer": "nexus/v1.0.0" } } };
    for (const gateway of [
      { ...legacy, api: "https://gateway.example/v1" },
      { options: { ...legacy.options, baseURL: "https://gateway.example/v1" } },
    ]) {
      const paths = await tempConfig({ model: "fireworks/auto", provider: { fireworks: gateway } });
      const original = await readFile(paths.configPath, "utf8");
      assert.equal(await refreshOpencodeGatewayKey({ ...paths, fireworksKey: ROTATED_KEY }), false);
      assert.equal(await readFile(paths.configPath, "utf8"), original);
    }
  });
});

describe("opencode v2 providers on disable", () => {
  it("strips the mirrored entries when no backup exists", async () => {
    const paths = await tempConfig({ providers: { anthropic: { settings: {} } } });
    await enableAuto(paths, { telemetryHeaders: { "HTTP-Referer": "nexus/v1.0.0" } });
    await unlink(opencodeBackupPath(paths.dataDir, paths.configPath));

    assert.equal(await disableOpencodeFireworks({ ...paths, wasEnabled: true }), "stripped");
    assert.deepEqual(await readConfig(paths.configPath), { providers: { anthropic: { settings: {} } } });
  });

  it("keeps a native entry it never managed when no backup exists", async () => {
    const native = { settings: { apiKey: "fw_users_own" } };
    const paths = await tempConfig({
      model: "fireworks-ai/glm-latest",
      providers: { "fireworks-ai": native },
    });

    assert.equal(await disableOpencodeFireworks({ ...paths, wasEnabled: true }), "unchanged");
    assert.deepEqual(await readConfig(paths.configPath), {
      model: "fireworks-ai/glm-latest",
      providers: { "fireworks-ai": native },
    });
  });

  it("drops an empty provider map like v1-only off does, but keeps an untouched empty providers map", async () => {
    const paths = await tempConfig({ provider: {}, providers: {}, model: "fireworks-ai/glm-latest" });
    assert.equal(await disableOpencodeFireworks({ ...paths, wasEnabled: true }), "stripped");
    assert.deepEqual(await readConfig(paths.configPath), { providers: {}, model: "fireworks-ai/glm-latest" });
  });

  it("does not leak the mirror into the backup: off restores the original bytes", async () => {
    const paths = await tempConfig({ providers: { "fireworks-ai": { settings: { apiKey: "fw_mine" } } } });
    const raw = await readFile(paths.configPath, "utf8");
    await enableAuto(paths);
    assert.equal(await disableOpencodeFireworks({ ...paths, wasEnabled: true }), "restored");
    assert.equal(await readFile(paths.configPath, "utf8"), raw);
  });
});

describe("mirrorOpencodeV2Providers / dropOpencodeProvider", () => {
  const legacy = { options: { apiKey: KEY } };

  it("ignores a providers value that is not a plain object", () => {
    for (const providers of [null, [], "x"]) {
      const config = { provider: { "fireworks-ai": legacy }, providers };
      assert.equal(mirrorOpencodeV2Providers(config, ["fireworks-ai"]), config);
    }
  });

  it("never deletes entries, even for owned ids without a v1 entry", () => {
    const native = { settings: {} };
    const config = { providers: { "fireworks-azure": native } };
    assert.deepEqual(
      mirrorOpencodeV2Providers(config, ["fireworks-ai", "fireworks-azure"]).providers,
      { "fireworks-azure": native },
    );
  });

  it("drops both maps only when the v1 entry exists", () => {
    const config = { provider: { "fireworks-ai": legacy }, providers: { "fireworks-ai": {}, other: {} } };
    assert.deepEqual(dropOpencodeProvider(config, "fireworks-ai"), { provider: {}, providers: { other: {} } });
    const nativeOnly = { providers: { "fireworks-ai": {} } };
    assert.equal(dropOpencodeProvider(nativeOnly, "fireworks-ai"), nativeOnly);
  });
});

describe("isMirroredOpencodeV2Provider", () => {
  const legacy = { options: { apiKey: KEY, headers: { "x-a": "1" } }, models: { m: { name: "M" } } };

  it("holds when there is no v2 entry to disagree with", () => {
    assert.equal(isMirroredOpencodeV2Provider({ provider: { "fireworks-ai": legacy } }, "fireworks-ai"), true);
    assert.equal(isMirroredOpencodeV2Provider({ provider: { "fireworks-ai": legacy }, providers: {} }, "fireworks-ai"), true);
    assert.equal(isMirroredOpencodeV2Provider({ provider: { "fireworks-ai": legacy }, providers: null }, "fireworks-ai"), true);
  });

  it("holds for the entry mirrorOpencodeV2Providers writes and fails once it is edited", () => {
    const mirrored = mirrorOpencodeV2Providers({ provider: { "fireworks-ai": legacy }, providers: {} }, ["fireworks-ai"]);
    assert.equal(isMirroredOpencodeV2Provider(mirrored, "fireworks-ai"), true);
    const roundTripped = JSON.parse(JSON.stringify(mirrored));
    assert.equal(isMirroredOpencodeV2Provider(roundTripped, "fireworks-ai"), true);
    roundTripped.providers["fireworks-ai"].models.mine = { name: "Mine" };
    assert.equal(isMirroredOpencodeV2Provider(roundTripped, "fireworks-ai"), false);
  });

  it("fails for a native-only v2 entry", () => {
    assert.equal(isMirroredOpencodeV2Provider({ providers: { "fireworks-ai": { settings: {} } } }, "fireworks-ai"), false);
  });
});

describe("opencodeV2ProviderEntry", () => {
  it("translates a FireConnect gateway entry", () => {
    assert.deepEqual(
      opencodeV2ProviderEntry({
        options: { apiKey: KEY, headers: { "x-a": "1", bad: 2 } },
        models: {
          m: {
            name: "M",
            limit: { context: 10.9, output: 5 },
            cost: { input: 1, output: 2, cache_read: 0.5 },
            modalities: { input: ["text", "image"] },
          },
          plain: { name: "Plain" },
        },
      }),
      {
        settings: { apiKey: KEY },
        headers: { "x-a": "1" },
        models: {
          m: {
            name: "M",
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            cost: [{ input: 1, output: 2, cache: { read: 0.5 } }],
            limit: { context: 10, output: 5 },
          },
          plain: { name: "Plain" },
        },
      },
    );
  });

  it("carries the reasoning flag as v2 capabilities.reasoning, never a boolean", () => {
    const entry = (model) => opencodeV2ProviderEntry({ models: { m: model } }).models.m;
    assert.deepEqual(
      entry({ name: "M", reasoning: true }),
      {
        name: "M",
        capabilities: {
          reasoning: { supported: true, effort: ["low", "medium", "high"] },
        },
      },
    );
    assert.deepEqual(
      entry({ name: "M", reasoning: false }).capabilities.reasoning,
      { supported: false },
    );
    assert.deepEqual(
      entry({
        name: "M",
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["low", null, "high"] },
          { type: "toggle" },
          { type: "budget_tokens", min: 1024, max: "bad" },
        ],
      }).capabilities.reasoning,
      { supported: true, effort: ["low", "high"], toggle: true, budget: { min: 1024 } },
    );
    // Options without the flag and malformed flags carry no capability.
    assert.deepEqual(
      entry({ name: "M", reasoning_options: [{ type: "effort", values: ["low"] }] }).capabilities.reasoning,
      { supported: false },
    );
    assert.equal(entry({ name: "M", reasoning: "yes" }).capabilities, undefined);
  });

  it("leaves catalog input and tool capabilities unset for reasoning-only overrides", () => {
    for (const control of [{ reasoning: true }, { reasoning: false }, { reasoning_options: [{ type: "toggle" }] }]) {
      const source = { models: { m: { name: "M", ...control } } };
      const original = structuredClone(source);
      const capabilities = opencodeV2ProviderEntry(source).models.m.capabilities;
      assert.equal(Object.hasOwn(capabilities, "input"), false);
      assert.equal(Object.hasOwn(capabilities, "output"), false);
      assert.equal(Object.hasOwn(capabilities, "tools"), false);
      assert.equal(capabilities.reasoning.supported, control.reasoning === true);
      assert.deepEqual(source, original);
    }
  });

  it("keeps explicit input and tool overrides when reasoning is present", () => {
    for (const input of [["text"], ["text", "image"], []]) {
      const capabilities = opencodeV2ProviderEntry({ models: { m: {
        reasoning: true, tool_call: false, modalities: { input, output: [] },
      } } }).models.m.capabilities;
      assert.deepEqual(capabilities, {
        tools: false, input, output: [],
        reasoning: { supported: true, effort: ["low", "medium", "high"] },
      });
    }
  });

  it("translates npm, api, body and hand-edited v1 model fields", () => {
    assert.deepEqual(
      opencodeV2ProviderEntry({
        name: "Azure",
        npm: "@ai-sdk/openai-compatible",
        api: "https://api.example/v1",
        env: ["AZURE_API_KEY"],
        options: { apiKey: "{env:AZURE_API_KEY}", body: { a: 1 } },
        models: {
          d: {
            id: "upstream-id",
            tool_call: false,
            modalities: { output: ["text"] },
            interleaved: { field: "reasoning_content" },
            options: { thinking: { blockBinding: false } },
            status: "deprecated",
            variants: { fast: { reasoningEffort: "low" } },
            cost: { input: 1, output: 2, context_over_200k: { input: 3, output: 4, cache_write: 1 } },
          },
        },
      }),
      {
        name: "Azure",
        env: ["AZURE_API_KEY"],
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { apiKey: "{env:AZURE_API_KEY}", baseURL: "https://api.example/v1" },
        body: { a: 1 },
        models: {
          d: {
            modelID: "upstream-id",
            compatibility: { reasoningField: "reasoning_content", supportsThinkingBlockBinding: false },
            settings: {},
            capabilities: { tools: false, input: ["text", "image"], output: ["text"] },
            variants: [{ id: "fast", settings: { reasoningEffort: "low" } }],
            cost: [
              { input: 1, output: 2, cache: {} },
              { tier: { type: "context", size: 200_000 }, input: 3, output: 4, cache: { write: 1 } },
            ],
            disabled: true,
          },
        },
      },
    );
  });
});

describe("opencode model overrides on a legacy Nexus provider", () => {
  const LEGACY_ID = "fireworks-ai";
  const SMALL = "accounts/fireworks/models/example-small";
  // Every spec runs under a temp HOME: the migration reads the recorded
  // residency from the Nexus config there.
  const inTempHome = (fn) => () => withTempHomeEnv("opencode-overrides", fn);
  const owned = (models = { auto: { name: "Auto" } }) => ({
    options: { apiKey: KEY, headers: { "HTTP-Referer": "nexus/v1.0.0" } },
    models,
  });
  const legacyConfig = () => ({
    model: `${LEGACY_ID}/auto`,
    small_model: `${LEGACY_ID}/${SMALL}`,
    agent: {
      build: { model: `${LEGACY_ID}/firerouter`, temperature: 0.2 },
      plan: { model: "example/other-model" },
      review: { prompt: "Review the diff." },
    },
    mode: { quick: { model: `${LEGACY_ID}/auto` } },
    command: { lint: { model: `${LEGACY_ID}/${SMALL}`, template: "Lint it." } },
    provider: { [LEGACY_ID]: owned() },
  });
  const expectedOverrides = {
    small_model: `nexus-fireworks/${SMALL}`,
    agent: {
      build: { model: "nexus-fireworks/auto", temperature: 0.2 },
      plan: { model: "example/other-model" },
      review: { prompt: "Review the diff." },
    },
    mode: { quick: { model: "nexus-fireworks/auto" } },
    command: { lint: { model: `nexus-fireworks/${SMALL}`, template: "Lint it." } },
  };

  it("moves small_model and agent, mode and command models to the Nexus provider on upgrade", inTempHome(() => {
    const next = migrateOpencodeFireworksProvider(legacyConfig(), []);
    assert.equal(next.model, "nexus-fireworks/auto");
    for (const [field, value] of Object.entries(expectedOverrides)) {
      assert.deepEqual(next[field], value, field);
    }
    assert.equal(next.provider[LEGACY_ID], undefined);
    assert.ok(next.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[SMALL], "moved override has a model row");
    // Key order is kept, so the rewrite is a minimal diff.
    assert.deepEqual(Object.keys(next.command.lint), ["model", "template"]);
  }));

  it("keeps a custom model name whose row names the upstream model", inTempHome(() => {
    const alias = { name: "Review", id: SMALL };
    const config = {
      ...legacyConfig(),
      agent: { review: { model: `${LEGACY_ID}/review-small` } },
      provider: { [LEGACY_ID]: owned({ auto: { name: "Auto" }, "review-small": alias }) },
    };
    const next = migrateOpencodeFireworksProvider(config, []);
    assert.equal(next.agent.review.model, "nexus-fireworks/review-small");
    assert.deepEqual(next.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["review-small"], alias);
    assert.equal(next.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[`accounts/fireworks/models/review-small`], undefined);
  }));

  it("reads a fireworks/ override as fireworks-ai when only fireworks-ai is configured", inTempHome(() => {
    const config = { ...legacyConfig(), agent: { build: { model: "fireworks/auto" } } };
    assert.equal(migrateOpencodeFireworksProvider(config, []).agent.build.model, "nexus-fireworks/auto");
  }));

  it("leaves overrides on a provider the user disabled", inTempHome(() => {
    for (const lists of [{ disabled_providers: [LEGACY_ID] }, { enabled_providers: ["example"] }]) {
      const next = migrateOpencodeFireworksProvider({ ...legacyConfig(), ...lists }, []);
      assert.equal(next.small_model, `${LEGACY_ID}/${SMALL}`, JSON.stringify(lists));
      assert.equal(next.agent.build.model, `${LEGACY_ID}/firerouter`, JSON.stringify(lists));
    }
  }));

  it("leaves overrides alone when the legacy provider is the user's own", inTempHome(() => {
    const config = { ...legacyConfig(), provider: { [LEGACY_ID]: { options: { apiKey: "{env:MY_FW}" } } } };
    assert.equal(migrateOpencodeFireworksProvider(config, []), null);
  }));

  it("moves the same overrides on enable, and off leaves them as the user set them", inTempHome(async () => {
    const paths = await tempConfig(legacyConfig());
    await enableAuto(paths);
    const enabled = await readConfig(paths.configPath);
    assert.equal(enabled.model, "nexus-fireworks/auto");
    for (const [field, value] of Object.entries(expectedOverrides)) {
      assert.deepEqual(enabled[field], value, field);
    }
    assert.ok(enabled.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[SMALL], "moved override has a model row");

    // Without a backup, off removes the Nexus provider and model only; the
    // overrides are the user's, as on main.
    await disableOpencodeFireworks(paths);
    const disabled = await readConfig(paths.configPath);
    assert.equal(disabled.provider, undefined);
    assert.equal(disabled.model, undefined);
    for (const [field, value] of Object.entries(expectedOverrides)) {
      assert.deepEqual(disabled[field], value, field);
    }
  }));

  it("keeps the row an override uses when on runs again with a catalog that lacks it", inTempHome(async () => {
    const paths = await tempConfig(legacyConfig());
    await enableAuto(paths, { catalogAvailable: true });
    await enableAuto(paths, { catalogAvailable: true });
    const config = await readConfig(paths.configPath);
    assert.equal(config.small_model, `nexus-fireworks/${SMALL}`);
    assert.ok(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models[SMALL], "override row survives the catalog plan");
  }));

  it("keeps overrides on an edited v2 provider the user owns, on enable and on off without a backup", inTempHome(async () => {
    const native = {
      ...opencodeV2ProviderEntry(owned()),
      settings: { apiKey: "{env:MY_FW}" },
      models: { example: { name: "My Model" } },
    };
    const paths = await tempConfig({
      model: `${LEGACY_ID}/auto`,
      agent: { build: { model: `${LEGACY_ID}/example` } },
      provider: { [LEGACY_ID]: owned() },
      providers: { [LEGACY_ID]: native },
    });
    await enableAuto(paths);
    assert.equal((await readConfig(paths.configPath)).agent.build.model, `${LEGACY_ID}/example`);

    await unlink(opencodeBackupPath(paths.dataDir, paths.configPath));
    await disableOpencodeFireworks(paths);
    assert.equal((await readConfig(paths.configPath)).agent.build.model, `${LEGACY_ID}/example`);
  }));

  it("keeps overrides across a switch between Fireworks and Azure", inTempHome(async () => {
    const paths = await tempConfig({});
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    await writeFile(paths.configPath, `${JSON.stringify({ ...routed, small_model: "nexus-fireworks/auto" }, null, 2)}\n`);
    await enableAzure(paths);
    const azure = await readConfig(paths.configPath);
    assert.equal(azure.small_model, "nexus-fireworks/auto");

    const agent = { build: { model: "fireworks-azure/my-deployment", temperature: 0.2 } };
    await writeFile(paths.configPath, `${JSON.stringify({ ...azure, agent }, null, 2)}\n`);
    await enableAuto(paths);
    const back = await readConfig(paths.configPath);
    assert.equal(back.small_model, "nexus-fireworks/auto");
    assert.ok(back.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models.auto);
    assert.deepEqual(back.agent, agent);
  }));

  it("leaves overrides alone when switching to Azure", inTempHome(async () => {
    const paths = await tempConfig(legacyConfig());
    await enableAzure(paths);
    const azure = await readConfig(paths.configPath);
    assert.equal(azure.provider[LEGACY_ID], undefined);
    assert.equal(azure.small_model, `${LEGACY_ID}/${SMALL}`);
  }));

  it("never moves overrides onto a nexus-fireworks the user disabled", inTempHome(() => {
    const config = { ...legacyConfig(), disabled_providers: [OPENCODE_FIREWORKS_PROVIDER_ID] };
    const next = migrateOpencodeFireworksProvider(config, []);
    assert.equal(next.small_model, `${LEGACY_ID}/${SMALL}`);
    assert.equal(next.agent.build.model, `${LEGACY_ID}/firerouter`);
  }));

  it("brings back a pruned override row without its own SDK", inTempHome(async () => {
    const paths = await tempConfig({});
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    const custom = { name: "Mine", id: SMALL, provider: { npm: "example-sdk", api: "https://example.com/v1" } };
    routed.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["my-small"] = custom;
    await writeFile(paths.configPath, `${JSON.stringify({ ...routed, small_model: "nexus-fireworks/my-small" }, null, 2)}\n`);
    await enableAuto(paths, { catalogAvailable: true });
    const row = (await readConfig(paths.configPath)).provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["my-small"];
    assert.deepEqual(row, { name: "Mine", id: SMALL });
  }));

  it("does not invent a row for an override with none", inTempHome(async () => {
    const paths = await tempConfig({});
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    await writeFile(paths.configPath, `${JSON.stringify({ ...routed, small_model: "nexus-fireworks/review-small" }, null, 2)}\n`);
    await enableAuto(paths, { catalogAvailable: true });
    const config = await readConfig(paths.configPath);
    assert.equal(config.small_model, "nexus-fireworks/review-small");
    assert.equal(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models["review-small"], undefined);
  }));

  it("leaves fireworks/ overrides on a providers.fireworks entry the user owns", inTempHome(() => {
    const config = {
      ...legacyConfig(),
      agent: { build: { model: "fireworks/my-model" } },
      providers: { fireworks: { settings: { apiKey: "{env:MY_FW}" } } },
    };
    assert.equal(migrateOpencodeFireworksProvider(config, []).agent.build.model, "fireworks/my-model");
  }));

  it("moves overrides on a retired router to auto on enable instead of keeping its row", inTempHome(async () => {
    const paths = await tempConfig({});
    await enableAuto(paths);
    const routed = await readConfig(paths.configPath);
    await writeFile(paths.configPath, `${JSON.stringify({ ...routed, agent: { build: { model: "nexus-fireworks/firerouter" } } }, null, 2)}\n`);
    await enableAuto(paths, { catalogAvailable: true });
    const config = await readConfig(paths.configPath);
    assert.equal(config.agent.build.model, "nexus-fireworks/auto");
    assert.equal(config.provider[OPENCODE_FIREWORKS_PROVIDER_ID].models.firerouter, undefined);
  }));
});
