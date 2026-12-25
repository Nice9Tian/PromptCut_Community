/**
 * Default hosted URL (contract `docs/plan/shared-project-contract.md` section 3, acceptance check SP6).
 *
 * Addresses of the hosted side (current domain, as well as replaced IPs and sslip.io names) are
 * written only in the closed-source product declaration (`product-state.mjs` / `server/auth/product.mjs`;
 * public release has no hosted side, so it receives `null` here). Gatekeeper:
 * `cloud/server/test/hosted-migrate.test.mjs` on the closed-source side, G6 in
 * `community-boundary.test.mjs` in the public tree. Anywhere else requiring the hosted URL must
 * obtain it via `resolveHostedUrl`.
 *
 * Override order (highest priority first):
 * 1. Value modified in the UI (wired in C6.5, passed in by the caller via `ui`);
 * 2. Otherwise environment variable `PROMPTCUT_HOSTED_URL`;
 * 3. Otherwise `DEFAULT_HOSTED_URL`. When this version has no hosted side, it is an empty string,
 *    and caller skips it as "no hosted side" without connecting anywhere.
 *
 * Empty string, whitespace-only, `null`, and `undefined` are all considered "unset", falling through
 * to the next tier. If set but not an `http(s)://` or `ws(s)://` URL, throws a TypeError: mistyped
 * URLs are not silently replaced with the default, avoiding connecting elsewhere while assuming it
 * connected to the user-configured host.
 *
 * Universal across browser and Node: imports no Node built-ins; without `process` in the browser,
 * tier 2 is naturally skipped.
 */
import { getProduct } from './product-state.mjs';
import { tr } from '../i18n/tr.mjs';

const sslipName = (ip) => `${ip.split('.').join('-')}.sslip.io`;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PORT_PATHS = Object.freeze({ 8787: '/hosted', 8788: '/media' });
// The hostname can only be followed by: port, path, query, fragment, quote, backslash (escaped once
// more in JSON), whitespace, delimiter, or end of string
const END = String.raw`(?=[:/?#"'\\\s,;)\]}<>]|$)`;

let cachedProduct = null;
let cachedConfig = null;

function hostedConfig() {
  const product = getProduct();
  if (product === cachedProduct && cachedConfig) return cachedConfig;
  const hostedHost = product.hosted?.host ?? null;
  const defaultHostedUrl = hostedHost ? `https://${hostedHost}/hosted` : '';
  const retiredIps = product.hosted?.retiredIps ?? [];
  const retiredNames = retiredIps.map(sslipName);
  const stageHosts = Object.freeze({ ...product.hosted?.stageHosts });
  const retiredHostedHosts = Object.freeze([...retiredIps, ...retiredNames].map((host) => [host, hostedHost]));
  const ips = retiredIps.map(escapeRe).join('|');
  const names = retiredNames.map(escapeRe).join('|');
  const markers = [...retiredIps, ...retiredNames];
  const portRe = ips ? new RegExp(String.raw`\b(https?|wss?)://(${ips}):(8787|8788)(?!\d)`, 'g') : null;
  const stageRe = names ? new RegExp(String.raw`(^|[/@.])(s[12])\.(${names})${END}`, 'g') : null;
  const hostRe = (ips || names) ? new RegExp(String.raw`(^|[/@.])(${[ips, names].filter(Boolean).join('|')})${END}`, 'g') : null;
  cachedProduct = product;
  cachedConfig = { hostedHost, defaultHostedUrl, retiredHostedHosts, stageHosts, markers, portRe, stageRe, hostRe };
  return cachedConfig;
}

const initial = hostedConfig();

/** Reaches document service via nginx `/hosted` on the node; asset service is under `/media` on the same origin */
export const DEFAULT_HOSTED_URL = initial.defaultHostedUrl;

/** Hostname-level mapping; the two direct port formats are replaced according to `PORT_PATHS` (see above) */
export const RETIRED_HOSTED_HOSTS = initial.retiredHostedHosts;

/** Replaces legacy hosted URLs in a string with current ones; returns the string unchanged if it has no legacy URLs */
export function migrateHostedText(text) {
  const cfg = hostedConfig();
  if (typeof text !== 'string' || !cfg.markers.length || !cfg.markers.some((m) => text.includes(m))) return text;
  let out = text;
  if (cfg.portRe) {
    out = out.replace(cfg.portRe, (_, scheme, _ip, port) => `${scheme.startsWith('ws') ? 'wss' : 'https'}://${cfg.hostedHost}${PORT_PATHS[port]}`);
  }
  if (cfg.stageRe) {
    out = out.replace(cfg.stageRe, (_, pre, stage) => pre + cfg.stageHosts[stage]);
  }
  if (cfg.hostRe) {
    out = out.replace(cfg.hostRe, (_, pre) => pre + cfg.hostedHost);
  }
  return out;
}

/**
 * Deep clones and replaces legacy hosted URLs in all strings (including object keys: recovery
 * record keys are JSON strings containing service URLs) with current ones.
 * Returns the original value itself if nothing needs replacing.
 */
export function migrateHostedDeep(value) {
  if (typeof value === 'string') return migrateHostedText(value);
  if (!value || typeof value !== 'object') return value;
  let changed = false;
  if (Array.isArray(value)) {
    const out = value.map((v) => { const m = migrateHostedDeep(v); if (m !== v) changed = true; return m; });
    return changed ? out : value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const mk = migrateHostedText(k), mv = migrateHostedDeep(v);
    if (mk !== k || mv !== v) changed = true;
    out[mk] = mv;
  }
  return changed ? out : value;
}

export const HOSTED_URL_ENV = 'PROMPTCUT_HOSTED_URL';

const isSet = (v) => typeof v === 'string' && v.trim() !== '';

function checked(value, from) {
  const text = value.trim();
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new TypeError(tr("The hosted address ({0}) is not a valid address", from));
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) throw new TypeError(tr("The hosted address ({0}) must be http(s):// or ws(s)://", from));
  return text.replace(/\/+$/, '');
}

/**
 * Resolves the hosted URL and its source in override order.
 * @param {object} [options]
 * @param {string | null} [options.ui] Value modified in the UI
 * @param {Record<string, string | undefined>} [options.env] Defaults to `process.env` (treated as
 *   empty in browser)
 * @returns {{ url: string, from: 'ui' | 'env' | 'default' }}
 */
export function hostedUrlChoice({ ui, env = globalThis.process?.env ?? {} } = {}) {
  if (isSet(ui)) return { url: checked(ui, 'ui'), from: 'ui' };
  const fromEnv = env?.[HOSTED_URL_ENV];
  if (isSet(fromEnv)) return { url: checked(fromEnv, 'env'), from: 'env' };
  return { url: hostedConfig().defaultHostedUrl, from: 'default' };
}

/** URL only: `hostedUrlChoice(options).url` */
export function resolveHostedUrl(options) {
  return hostedUrlChoice(options).url;
}
