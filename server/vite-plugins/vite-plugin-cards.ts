import type { Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { overridesRoot, overrideFileFor } from '../lib/card-overrides.mjs';
import { remotionLockSuffix } from '../../shared/remotionLock.mjs';
import { toRel, USER_OVERLAY_MODULE, resolveOverlayOnly, userOverlayModuleCode } from '../pipelines/card-authoring.ts';
import { registerCardsRoutes } from '../routes/cards.ts';
import { viteServerToRouteContext } from './vite-plugin-routes-bridge.ts';

export type {
  DomNode,
  CardFinding,
  CardCheck,
  CardInstallResult,
  CreateUserCardResult,
  SyncedInstallResult,
  HostCardSync,
} from '../routes/cards.ts';

export {
  isEditablePath,
  findCardFile,
  localImports,
  importClosure,
  sharedByCounts,
  hasCardDefObject,
  checkSourceEdit,
  backupBeforeEdit,
  decodeMappings,
  originalPosition,
  formatDomTree,
  isolateClipForDom,
  readCatalogSource,
  renderCatalog,
  translateCardSource,
  stripComments,
  reviewCardSource,
  suggestControls,
  checkCardSource,
  checkMonolithCard,
  applyCardPatch,
  MAX_BUNDLED_CARDS,
  installBundledCards,
  createUserCard,
  builtinCardIds,
  installSyncedFile,
  cardSyncKeys,
  cardCodeIdentity,
  createHostCardSync,
  USER_OVERLAY_MODULE,
  resolveOverlayOnly,
  userOverlayModuleCode,
  collectUserCardSources,
} from '../routes/cards.ts';

const { checkSyncedSource, rejectedStub, hostedWorkerKind, normalizeBrowserCssImports } = await (async () => {
  const pass = {
    hostedWorkerKind: (): 'resident' | 'isolated' | null => null,
    checkSyncedSource: (_rel: string, _source: string, _options?: { rootHas?: (p: string) => boolean }): { ok: boolean; errors: string[] } => ({ ok: true, errors: [] }),
    rejectedStub: (_rel: string, _errors: string[], _options?: { raw?: boolean }): string => 'export default null;\n',
    normalizeBrowserCssImports: (text: string): string => text,
  };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const gateFile = fs.existsSync(path.join(here, 'vite-plugin-hosted-gate.ts'))
    ? path.join(here, 'vite-plugin-hosted-gate.ts')
    : path.resolve(process.cwd(), 'server', 'vite-plugins', 'vite-plugin-hosted-gate.ts');
  if (!fs.existsSync(gateFile)) return pass;
  try {
    const mod: any = await import(pathToFileURL(gateFile).href);
    const sg = mod?.buildExtensions?.sourceGate;
    return sg ? { ...pass, ...sg } : pass;
  } catch {
    return pass;
  }
})();

export function cardOverridesLoader(): Plugin {
  let projectRoot = process.cwd();
  const hostedKind = hostedWorkerKind();
  return {
    name: 'promptcut-card-overrides',
    enforce: 'pre',
    configResolved(config) {
      projectRoot = config.root;
    },
    resolveId(source, importer) {
      return resolveOverlayOnly(projectRoot, source, importer);
    },
    load(id) {
      if (!overridesRoot()) return null;
      const file = id.split('?')[0];
      if (!path.isAbsolute(file)) return null;
      if (!id.includes('?') && path.resolve(file) === path.resolve(projectRoot, USER_OVERLAY_MODULE)) return userOverlayModuleCode(projectRoot);
      const o = overrideFileFor(projectRoot, file);
      if (!o || !fs.existsSync(o)) return null;
      this.addWatchFile(o);
      const text = fs.readFileSync(o, 'utf8');
      if (hostedKind) {
        const rel = toRel(projectRoot, file);
        const verdict = hostedKind === 'isolated' ? checkSyncedSource(rel, text, { rootHas: (p: string) => fs.existsSync(path.join(projectRoot, p)) }) : { ok: false, errors: ['The resident worker process does not load any code brought in by projects'] };
        if (!verdict.ok) {
          console.log(`[page-gate] source-rejected ${JSON.stringify({ rel, errors: verdict.errors.slice(0, 3) })}`);
          return rejectedStub(rel, verdict.errors, { raw: /[?&]raw\b/.test(id) });
        }
      }
      if (/[?&]raw\b/.test(id)) return `export default ${JSON.stringify(text.replace(/\r\n/g, "\n"))}`;
      if (hostedKind === 'isolated' && file.endsWith('.css')) return normalizeBrowserCssImports(text);
      return text;
    },
    transform(code, id) {
      if (/[?&](raw|url|inline|worker|sharedworker)\b/.test(id)) return null;
      const file = id.split('?')[0];
      if (!/\.tsx?$/.test(file) || !path.isAbsolute(file)) return null;
      const rel = toRel(projectRoot, file);
      if (!rel.startsWith('src/cards/user/')) return null;
      const suffix = remotionLockSuffix(rel, code);
      return suffix ? { code: code + suffix, map: null } : null;
    },
  };
}

export default function vitePluginCards(): Plugin[] {
  return [cardOverridesLoader(), {
    name: 'promptcut-cards',
    configureServer(server) {
      registerCardsRoutes(viteServerToRouteContext(server));
    },
  }];
}
