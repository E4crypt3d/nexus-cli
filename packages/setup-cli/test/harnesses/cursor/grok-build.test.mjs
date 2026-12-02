import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { darwinSpecCmdlineMatches, isIdeRunning, pgrepArgs, runPgrep } from "../../../lib/io/ide-running.mjs";
import { CURSOR_BUNDLE_SPECS, CURSOR_PROCESS_SPEC, cursorRunningAppLabel, cursorRunningMessage } from "../../../lib/harnesses/cursor/sqlite.mjs";
import { CURSOR_APP_BUNDLES, cursorAppImagePattern, cursorAppLabel } from "../../../lib/harnesses/cursor/app-label.mjs";
import { checkHarnessInstall } from "../../../lib/harness/detect.mjs";
import { withTempHome } from "../../helpers.mjs";

/** An app bundle with something in it: empty folders never count as an install. */
async function fakeBundle(dir) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, ".keep"), "");
}

// Grok Build is a Cursor build: `Grok Build.app` runs the `Cursor` executable
// against the same state.vscdb, so `nexus cursor` must treat it as Cursor.

describe("Cursor process guard covers Grok Build", () => {
  const matches = darwinSpecCmdlineMatches(CURSOR_PROCESS_SPEC.darwinPattern);

  it("matches Cursor.app and Grok Build.app main processes on macOS", () => {
    assert.equal(matches("/Applications/Cursor.app/Contents/MacOS/Cursor"), true);
    assert.equal(matches("/Applications/Grok Build.app/Contents/MacOS/Cursor"), true);
    assert.equal(matches("/Users/x/Applications/Grok Build.app/Contents/MacOS/Cursor --enable-foo"), true);
  });

  it("ignores helpers, the pgrep itself, and the unrelated Grok Bot app", () => {
    assert.equal(matches("/Applications/Grok Build.app/Contents/MacOS/Cursor --type=renderer"), false);
    assert.equal(matches(`pgrep -f ${CURSOR_PROCESS_SPEC.darwinPattern}`), false);
    assert.equal(matches("/Applications/Grok Bot.app/Contents/MacOS/Grok Bot"), false);
    assert.equal(matches("/Applications/CursorXapp/Contents/MacOS/Cursor"), false);
  });
});

describe("one list drives every Cursor/Grok Build matcher", () => {
  const mainCmdline = (name) => `/Applications/${name}.app/Contents/MacOS/Cursor`;

  it("the guard matches every bundle name, and each per-bundle spec only its own", () => {
    const guard = darwinSpecCmdlineMatches(CURSOR_PROCESS_SPEC.darwinPattern);
    assert.deepEqual(CURSOR_BUNDLE_SPECS.map(([name]) => name), [...CURSOR_APP_BUNDLES]);
    for (const name of CURSOR_APP_BUNDLES) {
      assert.equal(guard(mainCmdline(name)), true, `guard misses ${name}`);
    }
    for (const [name, spec] of CURSOR_BUNDLE_SPECS) {
      const matches = darwinSpecCmdlineMatches(spec.darwinPattern);
      for (const other of CURSOR_APP_BUNDLES) {
        assert.equal(matches(mainCmdline(other)), other === name, `${name} spec vs ${other}`);
      }
    }
  });

  it("the AppImage match covers every bundle name, with or without the space", () => {
    const appImage = cursorAppImagePattern();
    for (const name of CURSOR_APP_BUNDLES) {
      for (const spelled of [name, name.replace(/ /g, "-"), name.replace(/ /g, "")]) {
        assert.ok(appImage.test(`${spelled}-1.2.3-x86_64.AppImage`), `AppImage misses ${spelled}`);
      }
    }
    assert.equal(appImage.test("Grok Bot-1.3.0-x86_64.AppImage"), false);
  });
});

describe("running-app lookup is per user", () => {
  it("limits pgrep to the given uid, so another account's app never blocks", () => {
    assert.deepEqual(pgrepArgs("X\\.app", 501), ["-u", "501", "-f", "X\\.app"]);
    assert.deepEqual(pgrepArgs("X\\.app", 0), ["-u", "0", "-f", "X\\.app"]);
    // No uid (e.g. no process.getuid): falls back to every user's processes.
    assert.deepEqual(pgrepArgs("X\\.app", null), ["-f", "X\\.app"]);
  });

  it("falls back to every user's processes when pgrep rejects -u (BusyBox)", () => {
    if (typeof process.getuid !== "function") return; // no -u to reject on Windows
    const calls = [];
    // BusyBox: `-u` is an unknown option (usage on stderr, exit 1); `-f` works.
    const busybox = (cmd, args) => {
      calls.push(args);
      return args[0] === "-u"
        ? { status: 1, stdout: "", stderr: "pgrep: unrecognized option: u\nUsage: pgrep ..." }
        : { status: 0, stdout: "4242\n", stderr: "" };
    };
    assert.equal(runPgrep("X", busybox).stdout, "4242\n");
    assert.deepEqual(calls.map((args) => args[0]), ["-u", "-f"]);

    // A plain "no match" (exit 1, silent) is not retried: nothing is running.
    calls.length = 0;
    const none = (cmd, args) => (calls.push(args), { status: 1, stdout: "", stderr: "" });
    assert.equal(runPgrep("X", none).status, 1);
    assert.equal(calls.length, 1);
  });

  it("the running guard itself goes through the fallback (BusyBox host)", () => {
    if (typeof process.getuid !== "function") return;
    const spec = { linuxPattern: "[/]cursor([[:space:]]|$)", darwinPattern: "x", windowsImage: "x" };
    const calls = [];
    const busybox = (cmd, args) => {
      calls.push(args);
      return args[0] === "-u"
        ? { status: 1, stdout: "", stderr: "pgrep: unrecognized option: u" }
        : { status: 0, stdout: "4242\n", stderr: "" };
    };
    // The rejected `-u` must not read as "not running": the guard stays on.
    assert.equal(isIdeRunning(spec, { platform: "linux", spawn: busybox }), true);
    assert.deepEqual(calls.map((args) => args[0]), ["-u", "-f"]);
    // And a silent no-match on a pgrep that accepts `-u` is "not running".
    const none = () => ({ status: 1, stdout: "", stderr: "" });
    assert.equal(isIdeRunning(spec, { platform: "linux", spawn: none }), false);
  });
});

describe("cursorAppLabel", () => {
  it("says Grok Build only when it is the sole macOS install", async () => {
    await withTempHome("cursor-label-", async (home) => {
      const root = path.join(home, "root");
      const opts = { platform: "darwin", home, root };
      assert.equal(cursorAppLabel(opts), "Cursor");
      await fakeBundle(path.join(root, "Applications", "Grok Build.app"));
      assert.equal(cursorAppLabel(opts), "Grok Build");
      // An empty leftover Cursor.app isn't an install (same rule as detection).
      await mkdir(path.join(home, "Applications", "Cursor.app"), { recursive: true });
      assert.equal(cursorAppLabel(opts), "Grok Build");
      await fakeBundle(path.join(home, "Applications", "Cursor.app"));
      assert.equal(cursorAppLabel(opts), "Cursor");
      assert.equal(cursorAppLabel({ ...opts, platform: "linux" }), "Cursor");
    });
  });

  it("names the app that is open, not just the one installed", () => {
    // Run each per-bundle spec through the real macOS matcher against the
    // command lines of the apps that are "open".
    const mainCmdline = (name) => `/Applications/${name}.app/Contents/MacOS/Cursor`;
    const running = (...apps) => (spec) => {
      const matches = darwinSpecCmdlineMatches(spec.darwinPattern);
      return apps.some((app) => matches(mainCmdline(app)));
    };
    const opts = { platform: "darwin", home: "/nonexistent-home" };
    assert.equal(cursorRunningAppLabel({ ...opts, isRunning: running("Grok Build") }), "Grok Build");
    assert.equal(cursorRunningAppLabel({ ...opts, isRunning: running("Cursor") }), "Cursor");
    assert.equal(cursorRunningAppLabel({ ...opts, isRunning: running("Cursor", "Grok Build") }), "Cursor and Grok Build");
    // Neither open (or another platform): the installed app's name.
    assert.equal(cursorRunningAppLabel({ ...opts, isRunning: running() }), "Cursor");
    assert.equal(cursorRunningAppLabel({ platform: "linux", isRunning: () => { throw new Error("unused"); } }), "Cursor");
  });

  it("names the app in the running message", () => {
    assert.match(cursorRunningMessage("Grok Build"), /^Grok Build is running\. Quit Grok Build \(/);
    assert.match(cursorRunningMessage(), /^Cursor is running\./);
  });
});

describe("Grok Build counts as a Cursor install", () => {
  it("darwin: Grok Build.app alone is detected", async () => {
    await withTempHome("detect-grok-build-app-", async (home) => {
      const root = path.join(home, "root");
      const options = { env: { PATH: path.join(home, "bin") }, platform: "darwin", root };
      assert.equal(checkHarnessInstall(home, "cursor", options).state, "missing");
      const app = path.join(root, "Applications", "Grok Build.app");
      await mkdir(app, { recursive: true });
      await writeFile(path.join(app, ".keep"), "");
      assert.equal(checkHarnessInstall(home, "cursor", options).state, "installed");
    });
  });

  it("a bare `grok-build` command alone is not an install", async () => {
    // Grok Build also names a separate terminal tool, so the command on PATH
    // can't tell the editor apart; only the bundle, AppImage, or logs count.
    await withTempHome("detect-grok-build-cmd-", async (home) => {
      const bin = path.join(home, "bin");
      const options = { env: { PATH: bin }, platform: "linux", root: path.join(home, "root") };
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, "grok-build"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      assert.equal(checkHarnessInstall(home, "cursor", options).state, "missing");
    });
  });

  it("linux: a Grok Build AppImage alone is detected", async () => {
    await withTempHome("detect-grok-build-appimage-", async (home) => {
      const options = { env: { PATH: "" }, platform: "linux", root: path.join(home, "root") };
      assert.equal(checkHarnessInstall(home, "cursor", options).state, "missing");
      await mkdir(path.join(home, "Applications"), { recursive: true });
      // A folder that only carries the AppImage's name isn't an install.
      await mkdir(path.join(home, "Applications", "Grok Build-1.2.3-x86_64.AppImage"), { recursive: true });
      assert.equal(checkHarnessInstall(home, "cursor", options).state, "missing");
      await writeFile(path.join(home, "Applications", "Grok Build-1.3.0-x86_64.AppImage"), "fake");
      assert.equal(checkHarnessInstall(home, "cursor", options).state, "installed");
    });
  });
});
