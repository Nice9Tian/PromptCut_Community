import { getSkinMode, setSkinMode } from "../skins/useSkin";

/**
 * Embed mode detection for hosting PromptCut inside an external workspace shell
 * (such as yj-studio) where an external agent drives PromptCut via MCP and the
 * built-in AI chat sidebar should be hidden.
 *
 * Activated by URL query params:
 *   - `?embed=yj-studio` (or any non-empty value other than `0` / `false`)
 *   - `?hideAi=1` (or `true`)
 *
 * Optional theme sync:
 *   - Initial URL query param: `?theme=light|dark`
 *   - Runtime postMessage from parent shell:
 *     `{ type: "yj-studio:theme", theme: "light" | "dark" }`
 *     or `{ type: "promptcut:set-theme", theme: "light" | "dark" }`
 */
export function isEmbedMode(): boolean {
  if (typeof location === "undefined") return false;
  try {
    const q = new URLSearchParams(location.search);
    const embed = (q.get("embed") || "").trim().toLowerCase();
    if (embed && embed !== "0" && embed !== "false") return true;
    const hideAi = (q.get("hideAi") || "").trim().toLowerCase();
    if (hideAi === "1" || hideAi === "true") return true;
  } catch {
    // ignore malformed location.search
  }
  return false;
}

export function embedThemeParam(): "light" | "dark" | null {
  if (typeof location === "undefined") return null;
  try {
    const t = (new URLSearchParams(location.search).get("theme") || "").trim().toLowerCase();
    if (t === "light" || t === "dark") return t;
  } catch {
    // ignore
  }
  return null;
}

function normalizeTheme(value: unknown): "light" | "dark" | null {
  if (value === "light" || value === "dark") return value;
  return null;
}

/**
 * Initializes query-param theme sync and parent <-> iframe postMessage bridge.
 * Safe no-op when not in embed mode.
 */
export function initEmbedBridge(): () => void {
  const initialTheme = embedThemeParam();
  if (initialTheme) {
    setSkinMode(initialTheme, { persist: false });
  }
  if (!isEmbedMode() || typeof window === "undefined") {
    return () => {};
  }

  document.documentElement.dataset.pcEmbed = "1";

  const notifyReady = () => {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(
          { type: "promptcut:ready", embed: true, theme: getSkinMode() },
          "*",
        );
      }
    } catch {
      // ignore cross-origin postMessage errors
    }
  };

  const onMessage = (event: MessageEvent) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    const msg = data as { type?: unknown; theme?: unknown };
    if (msg.type === "yj-studio:theme" || msg.type === "promptcut:set-theme") {
      const next = normalizeTheme(msg.theme);
      if (next) setSkinMode(next, { persist: false });
    } else if (msg.type === "yj-studio:ping" || msg.type === "promptcut:ping") {
      notifyReady();
    }
  };

  window.addEventListener("message", onMessage);
  notifyReady();

  return () => {
    window.removeEventListener("message", onMessage);
    delete document.documentElement.dataset.pcEmbed;
  };
}
