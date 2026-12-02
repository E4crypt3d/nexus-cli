/**
 * Fireworks Nexus for Pi, two footer lines:
 *
 * - While the selected model routes each request on the server (Nexus Auto, a
 *   router), which model answered, as Claude Code's status line does:
 *   `Nexus Auto → <served model>`, in the user's Pi theme colors. Pi records
 *   the served model as `responseModel` on each assistant message; this only
 *   reads it.
 * - While the account's Ultra-fast boost runs, the same badge Claude Code and
 *   OpenCode show: `ϟ Ultra-fast 100%, 5h 00m left`. The boost check is the
 *   Claude Code mod's rewards.mjs and the OpenCode plugin's ultrafast.mjs,
 *   copied in beside this file by `nexus pi on`. It sends the key Pi resolves
 *   for its Fireworks provider (only an `fw_` key) to the Fireworks gateway,
 *   at most every two minutes, and only in Pi's interactive UI.
 *   `NEXUS_ULTRAFAST_STATUS=0` turns it off; `NEXUS_ULTRAFAST_MOCK_URL`
 *   points it at a loopback mock, which gets a placeholder key instead.
 *
 * Installed by `nexus pi on` into ~/.pi/agent/extensions/fireworks-nexus/ (Pi
 * discovers it there) and removed by `off`. It runs inside Pi, so it must
 * never break Pi: no static imports (the boost modules load lazily, and the
 * served-model line works without them), every handler is wrapped in
 * try/catch, and a Pi without `ctx.ui.setStatus` just shows nothing.
 */

export const STATUS_KEY = "fireworks-nexus";
/** The Ultra-fast badge's own footer status, beside the served-model line. */
export const ULTRAFAST_STATUS_KEY = "fireworks-nexus-ultrafast";
/** How often the badge redraws its time left; the checker paces the network itself (BOOST_CHECK_MS). */
export const BADGE_REFRESH_MS = 15_000;
const PROVIDER = "fireworks";
/** Nexus Auto's model id, short form (`accounts/fireworks/routers/auto` too). */
const AUTO_ID = "auto";

/** How the footer names the selection: Nexus Auto by its product name, any other router by its short id. */
export function selectionLabel(chosen) {
  return chosen === AUTO_ID ? "Nexus Auto" : chosen;
}

/**
 * The last path segment of a model id: `accounts/fireworks/routers/auto` →
 * `auto`. The id comes from the server and goes straight to the terminal, so
 * every control and format character is dropped: C0, C1 and DEL, bidi marks,
 * embeddings, overrides and isolates, zero-width characters, and line and
 * paragraph separators (a superset of what rewards.mjs strips).
 */
export function shortModelId(id) {
  if (typeof id !== "string") return "";
  return (id.split("/").filter(Boolean).at(-1) ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
}

/**
 * Whether `served` is the model `chosen` already names: the same id, or the
 * base model of a serving-mode router (`<model>-fast`, `-ultrafast`,
 * `-turbo`), which runs that same model at its own speed. The slug rule of
 * the CLI's isModeRouterOf, inlined because this file has no static imports.
 */
export function isSameModel(chosen, served) {
  return served === chosen || chosen.match(/^(.+)-(?:fast|ultrafast|turbo)$/)?.[1] === served;
}

/**
 * The selected model and the model that served it, from the newest assistant
 * message in `messages` (oldest first) that Pi answered with the selection;
 * undefined when the selection isn't a Fireworks model or the answer came
 * from that same model (a pinned model, or a Fast / Ultra-fast router of
 * it). A failed or aborted request without a served model (from any model)
 * is skipped, so the footer keeps the last model that answered.
 * @returns {{ chosen: string, label: string, served: string } | undefined}
 */
export function servedModel(selected, messages) {
  if (!selected || selected.provider !== PROVIDER) return undefined;
  const chosen = shortModelId(selected.id);
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const served = shortModelId(message.responseModel);
    if (!served && (message.stopReason === "error" || message.stopReason === "aborted")) continue;
    if (message.provider !== selected.provider || message.model !== selected.id) return undefined;
    return served && !isSameModel(chosen, served) ? { chosen, label: selectionLabel(chosen), served } : undefined;
  }
  return undefined;
}

/** Plain footer text: `Nexus Auto → <served model>`, or undefined (see servedModel). */
export function servedModelStatus(selected, messages) {
  const pair = servedModel(selected, messages);
  return pair && `${pair.label} → ${pair.served}`;
}

/**
 * `pair` in the user's Pi theme: the selection and arrow muted, the served
 * model in the accent color, as Pi's own footer extensions do. Plain text
 * when the theme can't color (an older Pi, or a theme without the tokens).
 */
export function styleServedModel(pair, theme) {
  if (!pair) return undefined;
  const plain = `${pair.label} → ${pair.served}`;
  try {
    if (typeof theme?.fg !== "function") return plain;
    const styled = theme.fg("muted", `${pair.label} → `) + theme.fg("accent", pair.served);
    return typeof styled === "string" ? styled : plain;
  } catch {
    return plain;
  }
}

/** The key Pi resolved for its Fireworks provider, only when it is a Fireworks key. */
export function fireworksKey(value) {
  return typeof value === "string" && value.trim().startsWith("fw_") ? value.trim() : "";
}

/**
 * The badge text for `parts` (ultrafast.mjs's badgeParts): `ϟ Ultra-fast`
 * bold in the theme's warning color, then the share and time left, as
 * OpenCode's footer badge words it. Undefined without a boost.
 */
export function styleUltrafastBadge(parts, theme) {
  if (!parts) return undefined;
  const label = "ϟ Ultra-fast";
  const rest = ` ${[parts.share, `${parts.left} left`].filter(Boolean).join(", ")}`;
  try {
    if (typeof theme?.fg === "function") {
      const styled = theme.fg("warning", typeof theme.bold === "function" ? theme.bold(label) : label);
      if (typeof styled === "string") return styled + rest;
    }
  } catch {
    // Plain text below.
  }
  return label + rest;
}

/**
 * The Ultra-fast badge's state: `tick()` asks the checker (which skips
 * unless BOOST_CHECK_MS passed, never waits, and never throws) and redraws
 * the time left through `onParts`. `getKey` resolves Pi's Fireworks key on
 * each check; without an `fw_` key (and no mock) there is no boost and no
 * request. A mock URL gets rewards.mjs's placeholder key, never this one.
 * @param {{
 *   modules: { rewards: any, ultrafast: any },
 *   getKey: () => unknown,
 *   fetch: Function,
 *   env: Record<string, string | undefined>,
 *   now?: () => number,
 *   onParts: (parts: { share: string, left: string } | null) => void,
 * }} options
 */
export function createUltrafastBadge({ modules, getKey, fetch, env, now = Date.now, onParts }) {
  const { rewards, ultrafast } = modules;
  const cache = {};
  const boundFetch = ultrafast.boundedFetch(fetch);
  let boost = null;
  const render = () => onParts(ultrafast.badgeParts(boost, now()));
  const checker = ultrafast.createBoostChecker({
    env,
    now,
    isMock: (url) => Boolean(rewards.mockOrigin(url)),
    check: async ({ mockUrl }) => {
      const key = fireworksKey(await getKey());
      if (!key && !rewards.mockOrigin(mockUrl)) return { active: false };
      return rewards.fetchBoostStatus({ fetch: boundFetch, key, mockUrl, now: now(), cache });
    },
    onStatus: (status) => {
      boost = status?.active ? status : null;
      render();
    },
  });
  return {
    tick() {
      checker.tick();
      render();
    },
  };
}

function branchMessages(ctx) {
  return (ctx.sessionManager?.getBranch?.() ?? [])
    .filter((entry) => entry?.type === "message")
    .map((entry) => entry.message);
}

export default function fireworksNexus(pi) {
  let shown;
  const show = (ctx, text) => {
    if (text === shown || typeof ctx?.ui?.setStatus !== "function") return;
    shown = text;
    ctx.ui.setStatus(STATUS_KEY, text);
  };
  const guard = (handler) => (event, ctx) => {
    try {
      handler(event, ctx);
    } catch {
      // Never let the footer break Pi.
    }
  };
  const status = (ctx, model, messages) => styleServedModel(servedModel(model, messages), ctx?.ui?.theme);
  const refresh = (ctx, model = ctx.model) => show(ctx, status(ctx, model, branchMessages(ctx)));

  // The Ultra-fast badge: one timer per session, started on session_start in
  // Pi's interactive UI only (a print or RPC run never polls), unref'd so it
  // never keeps Pi alive, and stopped on session_shutdown. A stale start
  // (the session changed while the modules loaded) does nothing.
  let badgeTimer;
  let badgeShown;
  let generation = 0;
  const stopBadge = () => {
    generation += 1;
    if (badgeTimer) clearInterval(badgeTimer);
    badgeTimer = undefined;
  };
  const startBadge = (ctx) => {
    stopBadge();
    const interactive = ctx?.mode ? ctx.mode === "tui" : ctx?.hasUI === true;
    if (!interactive || typeof ctx?.ui?.setStatus !== "function") return;
    const started = generation;
    // null, not undefined: the first result, even "no boost", clears a badge an earlier session left.
    badgeShown = null;
    Promise.all([import("./rewards.mjs"), import("./ultrafast.mjs")])
      .then(([rewards, ultrafast]) => {
        if (started !== generation) return;
        if (ultrafast.boostChecksDisabled(process.env)) {
          ctx.ui.setStatus(ULTRAFAST_STATUS_KEY, undefined);
          return;
        }
        const badge = createUltrafastBadge({
          modules: { rewards, ultrafast },
          getKey: () => ctx.modelRegistry?.getApiKeyForProvider?.(PROVIDER),
          fetch: globalThis.fetch,
          env: process.env,
          onParts: (parts) => {
            // A check still in flight when the session ended or restarted must not touch the footer.
            if (started !== generation) return;
            const text = styleUltrafastBadge(parts, ctx.ui.theme);
            if (text === badgeShown) return;
            badgeShown = text;
            ctx.ui.setStatus(ULTRAFAST_STATUS_KEY, text);
          },
        });
        const tick = () => {
          try {
            badge.tick();
          } catch {
            // Never let the badge break Pi.
          }
        };
        tick();
        badgeTimer = setInterval(tick, BADGE_REFRESH_MS);
        badgeTimer.unref?.();
      })
      .catch(() => {
        // Without the boost modules there is no badge; the served-model line still shows.
        if (started === generation) ctx.ui.setStatus(ULTRAFAST_STATUS_KEY, undefined);
      });
  };

  try {
    pi.on("session_start", guard((_event, ctx) => {
      shown = null;
      refresh(ctx);
      startBadge(ctx);
    }));
    pi.on("session_shutdown", guard(() => stopBadge()));
    pi.on("session_tree", guard((_event, ctx) => refresh(ctx)));
    pi.on("model_select", guard((event, ctx) => refresh(ctx, event?.model ?? ctx.model)));
    // Streaming: show the served model as soon as the first chunk names it.
    pi.on("message_update", guard((event, ctx) => {
      if (event?.message?.responseModel) show(ctx, status(ctx, ctx.model, [event.message]));
    }));
    pi.on("message_end", guard((event, ctx) => {
      if (event?.message?.role !== "assistant") return;
      const text = status(ctx, ctx.model, [event.message]);
      if (text || event.message.responseModel || !["error", "aborted"].includes(event.message.stopReason)) {
        show(ctx, text);
      }
    }));
  } catch {
    // An older Pi without one of these events: no footer line.
  }
}
