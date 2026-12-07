import { tr } from "../i18n/index.ts";
import { getSkinMode, setSkinMode, subscribeSkin } from "../skins/useSkin";
import { actions, getState, subscribe as subscribeProject } from "../store/project";
import { isRailCollapsed, setRailCollapsed, subscribeRails } from "./sideRails";
import { effectiveActive, isSectionItem, SECTION_IDS, type SectionId } from "./dock/railLayout";
import { activateRailItem, getRailLayout, subscribeRailLayout } from "./dock/railStore";

/**
 * Embed mode detection and parent-shell bridge for hosting PromptCut inside an
 * external workspace shell (such as OpenCode / yj-studio) where an external
 * agent drives PromptCut via MCP and the built-in AI chat sidebar is hidden.
 *
 * Query parameters (all opt-in; standalone behavior is unchanged when absent):
 *   - `?embed=1` (or any non-empty value other than `0` / `false`) or `?hideAi=1`
 *     enables embed mode and hides the built-in AI chat sidebar.
 *   - `?rail=right` places the tool drawer (and icon rail, if visible) on the
 *     right side of the preview canvas instead of the left.
 *   - `?chrome=host` (or individual `?hideRail=1` and `?hideHeader=1`) lets the
 *     host shell render its own unified top bar and tool rail while delegating
 *     the actual editing drawers and native dialogs to PromptCut.
 *   - `?theme=light|dark` applies an initial light/dark skin without overwriting
 *     the user's standalone localStorage skin preference.
 *
 * Host <-> iframe postMessage protocol:
 *   Incoming (parent -> iframe):
 *     - `{ type: "promptcut:setTheme" | "promptcut:set-theme" | "yj-studio:theme", theme: "light" | "dark" }`
 *     - `{ type: "promptcut:setSection", section: SectionId | null, toggle?: boolean }`
 *     - `{ type: "promptcut:command", command: "undo" | "redo" | "openProjects" | "openVoice" | "openExport" | "save" }`
 *     - `{ type: "promptcut:ping" | "yj-studio:ping" }`
 *   Outgoing (iframe -> parent):
 *     - `{ type: "promptcut:ready", embed: true, theme, rail, hostChrome }`
 *     - `{ type: "promptcut:state", activeSection, drawerOpen, projectName, dirty, canUndo, canRedo, theme, sections }`
 */

function queryParams(): URLSearchParams | null {
  if (typeof location === "undefined") return null;
  try {
    return new URLSearchParams(location.search);
  } catch {
    return null;
  }
}

function truthyParam(q: URLSearchParams | null, name: string): boolean {
  if (!q) return false;
  const v = (q.get(name) || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function isEmbedMode(): boolean {
  const q = queryParams();
  if (!q) return false;
  const embed = (q.get("embed") || "").trim().toLowerCase();
  if (embed && embed !== "0" && embed !== "false") return true;
  return truthyParam(q, "hideAi");
}

export function embedRailSide(): "left" | "right" {
  const q = queryParams();
  if (!q) return "left";
  return (q.get("rail") || "").trim().toLowerCase() === "right" ? "right" : "left";
}

export function embedHideRail(): boolean {
  const q = queryParams();
  if (!q) return false;
  if ((q.get("chrome") || "").trim().toLowerCase() === "host") return true;
  return truthyParam(q, "hideRail");
}

export function embedHideHeader(): boolean {
  const q = queryParams();
  if (!q) return false;
  if ((q.get("chrome") || "").trim().toLowerCase() === "host") return true;
  return truthyParam(q, "hideHeader");
}

export function isHostChrome(): boolean {
  return embedHideRail() && embedHideHeader();
}

export function embedThemeParam(): "light" | "dark" | null {
  const q = queryParams();
  if (!q) return null;
  const t = (q.get("theme") || "").trim().toLowerCase();
  if (t === "light" || t === "dark") return t;
  return null;
}

function normalizeTheme(value: unknown): "light" | "dark" | null {
  if (value === "light" || value === "dark") return value;
  return null;
}

function sectionDescriptors(): { id: SectionId; label: string }[] {
  const labels: Record<SectionId, string> = {
    library: tr("Media library"),
    animations: tr("Animation"),
    effects: tr("Effects"),
    edit: tr("Edit"),
    captions: tr("Captions"),
  };
  return SECTION_IDS.map((id) => ({ id, label: labels[id] }));
}

const COMMAND_MAP: Record<string, string> = {
  undo: "undo",
  redo: "redo",
  openProjects: "open-projects",
  openVoice: "open-voice",
  openExport: "export-video",
  save: "save-project",
};

function postToParent(payload: Record<string, unknown>): void {
  try {
    if (typeof window !== "undefined" && window.parent && window.parent !== window) {
      window.parent.postMessage(payload, "*");
    }
  } catch {
    // ignore cross-origin postMessage errors
  }
}

function readHostState() {
  const layout = getRailLayout();
  const rawActive = effectiveActive(layout, "left");
  const activeSection: SectionId | null = rawActive && isSectionItem(rawActive) ? rawActive : null;
  const drawerOpen = !isRailCollapsed("left") && activeSection !== null;
  const store = getState();
  return {
    type: "promptcut:state",
    activeSection,
    drawerOpen,
    projectName: store.project.name || tr("Untitled"),
    dirty: !!store.dirty,
    canUndo: actions.canUndo(),
    canRedo: actions.canRedo(),
    theme: getSkinMode(),
    sections: sectionDescriptors(),
  };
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
  if (embedRailSide() === "right") document.documentElement.dataset.pcEmbedRail = "right";
  if (isHostChrome()) document.documentElement.dataset.pcHostChrome = "1";

  let lastStateJson = "";
  const emitState = (force = false) => {
    const state = readHostState();
    const json = JSON.stringify(state);
    if (!force && json === lastStateJson) return;
    lastStateJson = json;
    postToParent(state);
  };

  const notifyReady = () => {
    postToParent({
      type: "promptcut:ready",
      embed: true,
      theme: getSkinMode(),
      rail: embedRailSide(),
      hostChrome: isHostChrome(),
    });
    emitState(true);
  };

  const handleSetSection = (section: unknown, toggle: boolean) => {
    if (section === null || section === "") {
      setRailCollapsed("left", true);
      return;
    }
    if (typeof section !== "string" || !isSectionItem(section)) return;
    const active = effectiveActive(getRailLayout(), "left");
    if (toggle && !isRailCollapsed("left") && active === section) {
      setRailCollapsed("left", true);
      return;
    }
    activateRailItem(section, { expand: true });
  };

  const handleCommand = (command: unknown) => {
    if (typeof command !== "string") return;
    const mapped = COMMAND_MAP[command];
    if (!mapped) return;
    window.dispatchEvent(new CustomEvent("pc-titlebar-command", { detail: mapped }));
  };

  const onMessage = (event: MessageEvent) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    const msg = data as { type?: unknown; theme?: unknown; section?: unknown; toggle?: unknown; command?: unknown };
    if (msg.type === "promptcut:setTheme" || msg.type === "promptcut:set-theme" || msg.type === "yj-studio:theme") {
      const next = normalizeTheme(msg.theme);
      if (next) setSkinMode(next, { persist: false });
    } else if (msg.type === "promptcut:setSection") {
      handleSetSection(msg.section, Boolean(msg.toggle));
    } else if (msg.type === "promptcut:command") {
      handleCommand(msg.command);
    } else if (msg.type === "yj-studio:ping" || msg.type === "promptcut:ping") {
      notifyReady();
    }
  };

  window.addEventListener("message", onMessage);
  const unsubProject = subscribeProject(() => emitState(false));
  const unsubRail = subscribeRailLayout(() => emitState(false));
  const unsubCollapse = subscribeRails(() => emitState(false));
  const unsubSkin = subscribeSkin(() => emitState(false));

  notifyReady();

  return () => {
    window.removeEventListener("message", onMessage);
    unsubProject();
    unsubRail();
    unsubCollapse();
    unsubSkin();
    delete document.documentElement.dataset.pcEmbed;
    delete document.documentElement.dataset.pcEmbedRail;
    delete document.documentElement.dataset.pcHostChrome;
  };
}
