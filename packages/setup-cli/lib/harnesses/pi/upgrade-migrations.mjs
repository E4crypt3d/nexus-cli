import { isHarnessEnabled, readGlobalConfig } from "../../config/global-config.mjs";
import { piPathsFor } from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { piNexusProviderStatus, refreshPiCatalog } from "./core.mjs";
import { readConfigFile } from "../opencode/nexus-plugin/ultrafast.mjs";
import { installPiExtension, isPiExtensionStale, piExtensionDir } from "./nexus-extension.mjs";

/**
 * Recompute an enabled Pi's Nexus model rows (see refreshPiCatalog).
 * @param {string} home
 * @returns {Promise<boolean>} true when Pi's config was updated
 */
export async function refreshPiCatalogForHome(home) {
  if (!home || !await isHarnessEnabled(home, HARNESS.PI)) {
    return false;
  }
  return refreshPiCatalog({ ...piPathsFor({ home }), home });
}

/**
 * The Pi configs an upgrade looks at: the default one while Pi is enabled,
 * plus every `on --settings-path` config Nexus recorded (routed or not, the
 * default's state says nothing about them).
 * @param {string} home
 */
async function piUpgradePaths(home) {
  const entry = (await readGlobalConfig(home)).harnesses[HARNESS.PI];
  return [
    ...(entry?.enabled ? [piPathsFor({ home })] : []),
    ...(entry?.customPaths ?? []).map((overrides) => piPathsFor({ home, ...overrides })),
  ];
}

/**
 * Install or refresh the Nexus extension (the served-model footer line) for
 * each Pi config Nexus routes through Fireworks, the default one and any
 * recorded `--settings-path` one, so users who ran `on` before it existed get
 * it without another `on`. Offline: a file copy. A folder of the same name
 * Nexus didn't create is left alone. Configs sharing an extension folder are
 * handled once. One that fails doesn't stop the rest; the failure is thrown
 * after them, so the upgrade notice asks for `on`.
 * @param {string} home
 * @returns {Promise<boolean>} true when an extension was installed or refreshed
 */
export async function migratePiExtensionOnUpgrade(home) {
  if (!home) return false;
  let installed = false;
  const failed = new Set();
  const seen = new Set();
  for (const paths of await piUpgradePaths(home)) {
    const dir = piExtensionDir(paths.settingsPath);
    if (seen.has(dir)) continue;
    // An unreadable config doesn't claim the folder: a sibling config may still route it.
    try {
      // Bounded and non-blocking first, so a FIFO or huge file can't hang or flood the upgrade.
      await Promise.all([paths.settingsPath, paths.authPath].map((file) => readConfigFile(file).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      })));
      if (await piNexusProviderStatus({ ...paths, home }) !== "fireworks") continue;
    } catch {
      failed.add(dir);
      continue;
    }
    seen.add(dir);
    failed.delete(dir);
    try {
      if (!isPiExtensionStale(paths.settingsPath)) continue;
      if (!await installPiExtension(paths.settingsPath)) throw new Error("install failed");
      installed = true;
    } catch {
      failed.add(dir);
    }
  }
  if (failed.size) throw new Error(`could not install the Pi extension folder at ${[...failed].join(", ")}`);
  return installed;
}
