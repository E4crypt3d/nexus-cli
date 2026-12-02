import { existsSync } from "node:fs";
import path from "node:path";

import { isHarnessEnabled, readGlobalConfig } from "../../config/global-config.mjs";
import { dropRetiredModelId, fullFireworksResourceId, isRetiredModelId } from "../../fireworks/model-id.mjs";
import { catalogWithAutomaticAuto, registerableModelIds } from "../../fireworks/models.mjs";
import { refreshModelsDevFireworksRegistry } from "../../fireworks/models-dev-registry.mjs";
import { getServerlessCatalogSnapshot } from "../../fireworks/serverless-catalog-cache.mjs";
import { HARNESS } from "../../harness/id.mjs";
import {
  OPENCODE_FIREWORKS_PROVIDER_ID,
  OPENCODE_AZURE_PROVIDER_ID,
  hasEditedLegacyOpencodeRoute,
  migrateOpencodeFireworksProvider,
  opencodeConfigPath,
  opencodeProviderStatus,
  opencodeCurrentModelId,
  opencodeConfiguredFireworksProviderId,
  opencodeFireworksModelProviderId,
  opencodeWritableFireworksProviderId,
  opencodeProviderModelKey,
  retireOpencodeModelOverrides,
  withAuthoredOpencodeReasoningEffort,
  withOpencodeReasoningEffort,
  withoutModelsDevDuplicates,
  writeOpencodeConfig,
} from "./core.mjs";
import { opencodePluginDir, refreshOpencodePluginIfStale } from "./nexus-plugin.mjs";
import { CONFIG_HINT_FILE, opencodeConfigPathFor, readConfigFile } from "./nexus-plugin/ultrafast.mjs";
import { mirrorOpencodeV2Providers } from "./providers-v2.mjs";

/**
 * The default opencode.json of an enabled harness, when Nexus routes it
 * through one of the given statuses.
 * @param {string} home
 * @param {ReadonlyArray<string>} statuses
 */
async function readRoutedOpencodeConfig(home, statuses) {
  if (!home || !await isHarnessEnabled(home, HARNESS.OPENCODE)) {
    return null;
  }
  const configPath = opencodeConfigPath(home);
  const config = await readOpencodeUpgradeConfig(configPath);
  return config && statuses.includes(opencodeProviderStatus(config)) ? { configPath, config } : null;
}

async function readOpencodeUpgradeConfig(configPath) {
  const raw = await readConfigFile(configPath).catch((error) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
    throw error;
  });
  return raw.trim() ? JSON.parse(raw) : null;
}

async function opencodeUpgradeConfigPaths(home) {
  const entry = (await readGlobalConfig(home)).harnesses[HARNESS.OPENCODE];
  return [...new Set([
    ...(entry?.enabled ? [opencodeConfigPath(home)] : []),
    ...(entry?.customPaths ?? []).map((overrides) => overrides.configPath).filter(Boolean),
  ])];
}

export async function migrateOpencodeFireworksProviderOnUpgrade(home) {
  if (!home) return false;
  const candidates = await opencodeUpgradeConfigPaths(home);
  if (!candidates.length) return false;
  const catalog = getServerlessCatalogSnapshot()?.entries ?? [];
  const catalogModelIds = registerableModelIds(catalogWithAutomaticAuto(catalog));
  let migrated = false;
  let editedLegacy = false;
  let failed = false;
  for (const configPath of candidates) {
    try {
      const config = await readOpencodeUpgradeConfig(configPath);
      if (config && hasEditedLegacyOpencodeRoute(config)) {
        editedLegacy = true;
        continue;
      }
      const next = config && migrateOpencodeFireworksProvider(config, catalogModelIds);
      if (!next) continue;
      await writeOpencodeConfig(configPath, next, { mode: 0o600, providerIds: [OPENCODE_FIREWORKS_PROVIDER_ID] });
      migrated = true;
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("Could not migrate every OpenCode config");
  return (migrated || editedLegacy) && { migrated, emptyCatalog: catalog.length === 0, editedLegacy };
}

/**
 * Releases through 0.9.9 wrote only `provider`, which OpenCode v2 discards
 * when the same file has a native `providers[id]`. Mirror the managed entries
 * into an existing `providers` map of a Nexus-routed config.
 * @param {string} home
 * @returns {Promise<boolean>} true when opencode.json was updated
 */
export async function migrateOpencodeV2ProvidersOnUpgrade(home) {
  const routed = await readRoutedOpencodeConfig(home, ["fireworks", "azure"]);
  if (!routed) {
    return false;
  }
  const id = opencodeConfiguredFireworksProviderId(routed.config) ?? OPENCODE_AZURE_PROVIDER_ID;
  if (id !== OPENCODE_FIREWORKS_PROVIDER_ID && id !== OPENCODE_AZURE_PROVIDER_ID) return false;
  const mirrored = mirrorOpencodeV2Providers(routed.config, [id]);
  if (JSON.stringify(mirrored) === JSON.stringify(routed.config)) {
    return false;
  }
  await writeOpencodeConfig(routed.configPath, mirrored);
  return true;
}

/**
 * Move a Nexus-routed OpenCode install off FireRouter on upgrade: a
 * `model` selection naming a FireRouter route becomes the `auto` mix.
 * Provider model rows are left for the next `on`'s catalog refresh.
 * @param {string} home
 * @returns {Promise<boolean>} true when opencode.json was updated
 */
export async function migrateOpencodeFirerouterOnUpgrade(home) {
  const routed = await readRoutedOpencodeConfig(home, ["fireworks"]);
  if (!routed) {
    return false;
  }
  const { config, configPath } = routed;
  const id = opencodeWritableFireworksProviderId(config);
  if (!id) return false;
  const prefix = `${id}/`;
  const ref = config.model.slice(opencodeFireworksModelProviderId(config).length + 1);
  const migrated = dropRetiredModelId(ref);
  const provider = config.provider[id];
  const models = provider?.models && typeof provider.models === "object" && !Array.isArray(provider.models)
    ? provider.models
    : {};
  const keptModels = Object.fromEntries(
    Object.entries(models).filter(([id]) => !isRetiredModelId(id)),
  );
  const modelChanged = Boolean(ref) && migrated !== ref;
  const rowsChanged = Object.keys(keptModels).length !== Object.keys(models).length;
  // small_model and agent, mode and command overrides on a retired router
  // move to `auto` with the top-level model.
  const overrides = retireOpencodeModelOverrides(config, id);
  if (!modelChanged && !rowsChanged && overrides === config) {
    return false;
  }
  // Provider-key headers stay: Nexus Auto reads them now.
  await writeOpencodeConfig(configPath, {
    ...overrides,
    ...(modelChanged ? { model: `${prefix}${migrated}` } : {}),
    provider: {
      ...config.provider,
      [id]: {
        ...provider,
        models: keptModels,
      },
    },
  }, { providerIds: [id] });
  return { model: modelChanged || rowsChanged, overrides: overrides !== config };
}

/**
 * Earlier releases wrote Auto and catalog-missing model rows without
 * `reasoning: true`, so OpenCode 1.x sent no `reasoning_effort` for the
 * effort a user picked. Add the flag to Auto, to models the reasoning
 * table lists, and to the currently selected model (the row Nexus manages
 * for this config, listed or not); values the user set stay as written.
 * A config without an Auto row is left to the auto backfill.
 * @param {string} home
 * @returns {Promise<boolean>} true when opencode.json was updated
 */
export async function migrateOpencodeReasoningEffortOnUpgrade(home) {
  const routed = await readRoutedOpencodeConfig(home, ["fireworks"]);
  const id = routed && opencodeWritableFireworksProviderId(routed.config);
  const provider = routed?.config.provider?.[id];
  const models = provider?.models;
  if (!models || typeof models !== "object" || Array.isArray(models)) {
    return false;
  }
  const next = Object.fromEntries(Object.entries(models)
    .map(([id, entry]) => [id, withOpencodeReasoningEffort(id, entry, provider.npm)]));
  const selected = routed ? opencodeCurrentModelId(routed.config) : null;
  const selectedRef = routed.config.model.slice(opencodeFireworksModelProviderId(routed.config).length + 1);
  const selectedKey = next[selectedRef] ? selectedRef : selected ? opencodeProviderModelKey(selected) : "";
  if (selectedKey && next[selectedKey]) {
    next[selectedKey] = withAuthoredOpencodeReasoningEffort(selectedKey, next[selectedKey], provider.npm);
  }
  if (Object.entries(models).every(([id, entry]) => next[id] === entry)) {
    return false;
  }
  const { config, configPath } = routed;
  await writeOpencodeConfig(configPath, {
    ...config,
    provider: { ...config.provider, [id]: { ...provider, models: next } },
  }, { providerIds: [id] });
  return true;
}

/**
 * Releases through 0.9.9 overrode router aliases under short keys that
 * models.dev now also lists, so OpenCode's `/models` showed them twice. Drop
 * those rows and point a default at a dropped key to its models.dev id. Without
 * the models.dev registry (offline), nothing changes.
 * @param {string} home
 * @returns {Promise<boolean>} true when opencode.json was updated
 */
export async function migrateOpencodePickerDuplicatesOnUpgrade(home) {
  const routed = await readRoutedOpencodeConfig(home, ["fireworks"]);
  const id = routed && opencodeWritableFireworksProviderId(routed.config);
  if (!id || id === OPENCODE_FIREWORKS_PROVIDER_ID) return false;
  const provider = routed.config.provider[id];
  const current = provider?.models;
  if (!current || typeof current !== "object" || Array.isArray(current)) {
    return false;
  }
  if (!Object.keys(current).some((id) => fullFireworksResourceId(id) !== id)) {
    return false;
  }
  await refreshModelsDevFireworksRegistry();
  const models = withoutModelsDevDuplicates(current);
  if (Object.keys(models).length === Object.keys(current).length) {
    return false;
  }
  const { config, configPath } = routed;
  const prefix = `${id}/`;
  const ref = config.model.slice(opencodeFireworksModelProviderId(config).length + 1);
  const model = Object.hasOwn(current, ref) && !Object.hasOwn(models, ref)
    ? `${prefix}${fullFireworksResourceId(ref)}`
    : config.model;
  await writeOpencodeConfig(configPath, {
    ...config,
    model,
    provider: { ...config.provider, [id]: { ...provider, models } },
  }, { providerIds: [id] });
  return true;
}

/**
 * Refresh the Nexus plugin folders of Fireworks-routed OpenCode configs when
 * this release ships different plugin files (e.g. the Ultra-fast banner), so
 * an upgrade alone brings them in. Covers the default config and every
 * `on --config-path` config Nexus recorded; each folder is refreshed for the
 * config its hint names, so it keeps its key source.
 * @param {string} home
 * @returns {Promise<boolean>} true when a plugin folder was updated
 */
export async function migrateOpencodePluginOnUpgrade(home) {
  if (!home) {
    return false;
  }
  const candidates = await opencodeUpgradeConfigPaths(home);
  let refreshed = false;
  const unreadable = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const dir = opencodePluginDir(candidate);
    if (seen.has(dir)) continue;
    seen.add(dir);
    const hinted = await opencodeConfigPathFor(dir);
    // No hint is an install from before hints: refresh it for its own config.
    // A hint that's there but unreadable (not a small regular file, or bad
    // JSON) can't say which config it served, so say so instead of guessing.
    if (!hinted && existsSync(path.join(dir, CONFIG_HINT_FILE))) {
      unreadable.push(path.join(dir, CONFIG_HINT_FILE));
      continue;
    }
    const configPath = hinted ?? candidate;
    // The same bounded, non-blocking reader the plugin uses: a recorded
    // config (possibly in a project folder) that became a FIFO, a device or
    // a huge file can't hang or flood the upgrade. Gone: nothing to refresh.
    // Not a small regular file: reported, as for a hint.
    if (!existsSync(configPath)) continue;
    let raw = "";
    try {
      raw = await readConfigFile(configPath);
    } catch {
      unreadable.push(configPath);
      continue;
    }
    if (!raw.trim()) continue;
    let config;
    try {
      config = JSON.parse(raw);
    } catch {
      continue; // bad JSON is the user's to fix; the others still refresh
    }
    if (!config || !opencodeWritableFireworksProviderId(config)) continue;
    if (await refreshOpencodePluginIfStale(configPath)) refreshed = true;
  }
  // After the others refreshed: the upgrade's failure note asks for `on`.
  if (unreadable.length) throw new Error(`can't read ${unreadable.join(", ")}`);
  return refreshed;
}
