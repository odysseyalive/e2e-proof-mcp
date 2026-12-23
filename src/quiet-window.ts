/**
 * A bot-wall window that stays out of the user's way (the user, 2026-12-23: "windows
 * are popping up everywhere when I'm trying to work"). web_fetch still opens a real
 * Chrome, since that is what a site lets through, but off screen and without taking the
 * focus. Most challenges clear by themselves in a real browser within seconds, so the
 * window comes and goes unseen; one that needs a person is brought up by the notice's
 * action. Nothing here touches the page: the human still solves what needs solving.
 *
 * Hyprland with a Lua config only: a client cannot place itself on Wayland, so the
 * compositor has to. Anywhere else openQuietly() returns undefined and the window opens
 * in view, as before. The rule matches only our own window class, lives in the running
 * compositor (no config file is written) and is set again before every window, since a
 * config reload drops it.
 */
import { execFile } from 'node:child_process';

export const QUIET_CLASS = 'e2e-proof-wall';

/** How long a quiet window has to clear by itself before the human is asked. */
export const QUIET_GRACE_MS = 20_000;

/** render_unfocused: an off-screen window gets no frames otherwise, and a challenge can stall on that. */
const RULE =
  `hl.window_rule({ name = "${QUIET_CLASS}", match = { class = "^${QUIET_CLASS}$" }, ` +
  'workspace = "special:e2e-proof silent", no_initial_focus = true, focus_on_activate = false, ' +
  'suppress_event = "activate activatefocus fullscreen maximize", render_unfocused = true })';

export interface QuietWindow {
  /** Extra Chrome arguments that make the rule match. */
  args: string[];
  /** The window's Chrome, once spawned: what show() brings up. */
  pid?: number;
  /** Bring the window to the workspace the user is on. Never throws. */
  show(): void;
}

/** Runs one Lua string in the compositor; resolves whether it took it. */
export type HyprEval = (lua: string) => Promise<boolean>;

const hyprEval: HyprEval = (lua) =>
  new Promise((resolve) => {
    execFile('hyprctl', ['eval', lua], { timeout: 3_000 }, (err, stdout) => resolve(!err && stdout.trim() === 'ok'));
  });

/** Prepare a quiet window, or undefined where one is not possible and the window opens in view. */
export async function openQuietly(
  deps: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; run?: HyprEval } = {},
): Promise<QuietWindow | undefined> {
  const env = deps.env ?? process.env;
  if ((deps.platform ?? process.platform) !== 'linux' || !env.HYPRLAND_INSTANCE_SIGNATURE || !env.WAYLAND_DISPLAY) return undefined;
  const run = deps.run ?? hyprEval;
  if (!(await run(RULE).catch(() => false))) return undefined;
  const quiet: QuietWindow = {
    args: [`--class=${QUIET_CLASS}`],
    show() {
      if (!quiet.pid) return;
      const w = `window = "pid:${quiet.pid}"`;
      void run(
        `local ws = hl.get_active_workspace(); hl.dispatch(hl.dsp.window.move({ workspace = tostring(ws.id), ${w} })); ` +
          `hl.dispatch(hl.dsp.focus({ ${w} }))`,
      ).catch(() => {});
    },
  };
  return quiet;
}
