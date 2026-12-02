import { ensureIdeStopped, isIdeRunning, quitInstruction } from "../../io/ide-running.mjs";
import { CURSOR_APP_BUNDLES, cursorAppLabel, cursorBundlePattern } from "./app-label.mjs";
import os from "node:os";
import {
  applyItemTableWrites,
  ensureItemTable,
  readItemTableValue,
} from "../vscode/vscdb-sqlite.mjs";

/* -------------------------------------------------------------------------- */
/* Cursor's `state.vscdb` is a VS Code `ItemTable` key/value store. The SQLite  */
/* access is IDE-agnostic and lives in `vscdb-sqlite.mjs`; these aliases keep   */
/* the historical Cursor-named API stable for callers.                          */
/* -------------------------------------------------------------------------- */

export const readCursorValue = readItemTableValue;
export const applyCursorWrites = applyItemTableWrites;
export const ensureCursorTable = ensureItemTable;

/* -------------------------------------------------------------------------- */
/* Running-Cursor guard — writes while Cursor is open get clobbered by its    */
/* WAL/in-memory state, so we refuse (with --force escape).                   */
/* -------------------------------------------------------------------------- */

export const CURSOR_PROCESS_SPEC = {
  // Grok Build is a Cursor build shipped as `Grok Build.app`: same `Cursor`
  // executable and the same state.vscdb, so its process guards the same store.
  // Built from CURSOR_APP_BUNDLES so the guard matches every detected name.
  darwinPattern: cursorBundlePattern(),
  // Unanchored + trailing boundary so it matches the real cmdline paths
  // (`/opt/cursor/cursor`, `/usr/share/cursor/cursor`, …) — the previous
  // `^cursor` anchor only matched a bare `cursor` at position 0 and never
  // detected Cursor on Linux, so `off`/`on` silently wrote while it was open.
  linuxPattern: "[/]cursor([[:space:]]|$)",
  // Ignore Electron helper/GPU/utility children (`--type=…`); only the main
  // process owns the on-disk store. Mirrors the VS Code spec.
  linuxCmdlineMatches: (cmdline) => !/\s--type=/.test(cmdline),
  windowsImage: "Cursor\\.exe",
};

/** Per-bundle macOS matchers, used only to name the app that is open. */
export const CURSOR_BUNDLE_SPECS = Object.freeze(CURSOR_APP_BUNDLES.map((name) => [
  name,
  { ...CURSOR_PROCESS_SPEC, darwinPattern: cursorBundlePattern([name]) },
]));

/**
 * The name to put in the "quit it first" prompt: the app that is open, so a
 * machine with both installed but only Grok Build running is told to quit
 * Grok Build. Falls back to the installed app's name when neither bundle can
 * be told apart (other platforms share one executable path).
 * @param {{ home?: string, platform?: string, isRunning?: (spec: object) => boolean }} [opts]
 * @returns {string}
 */
export function cursorRunningAppLabel({ home, platform = os.platform(), isRunning = isIdeRunning } = {}) {
  const installed = () => cursorAppLabel(home ? { home, platform } : { platform });
  if (platform !== "darwin") {
    return installed();
  }
  try {
    const open = CURSOR_BUNDLE_SPECS.filter(([, spec]) => isRunning(spec)).map(([name]) => name);
    if (open.length) return open.join(" and ");
  } catch {
    // fall through to the installed app's name
  }
  return installed();
}

/**
 * @param {string} [label] the app name shown to the user (see cursorRunningAppLabel)
 * @returns {string}
 */
export function cursorRunningMessage(label = "Cursor") {
  return `${label} is running. ${quitInstruction(label)} so the write isn't overwritten by its in-memory state, then rerun. Or pass --force to write anyway (not recommended).`;
}

/**
 * @returns {boolean} true if the Cursor (or Grok Build) GUI process is running.
 */
export function isCursorRunning() {
  return isIdeRunning(CURSOR_PROCESS_SPEC);
}

/**
 * Wait for Cursor to be quit before writing. Interactive: when Cursor is
 * running and stdin is a TTY, prints a "quit Cursor" message and re-prompts
 * (waiting for Enter) until Cursor is no longer running, then returns so the
 * caller's write proceeds. `force` skips the wait (warns instead).
 * Non-interactive throws `cursorRunningMessage()`. nexus does not close
 * or reopen Cursor — the user does.
 * @param {{ force?: boolean, home?: string }} [opts]
 */
export async function ensureCursorStopped({ force = false, home } = {}) {
  if (!isCursorRunning()) {
    return;
  }
  const label = cursorRunningAppLabel({ home });
  return ensureIdeStopped(CURSOR_PROCESS_SPEC, cursorRunningMessage(label), { force, label });
}
