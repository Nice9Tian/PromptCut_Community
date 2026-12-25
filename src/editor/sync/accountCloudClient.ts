/**
 * Desktop app account-cloud client singleton and target predicates.
 * Extracted from `accountMoveFlow.ts` so `recoveryAssociation.ts` can load it without
 * forming a cycle through `syncManager.ts` / `collab.ts` / `io/*`.
 */
import { ONLINE } from "../../online/mode";
import { createAccountClient, loadAccountExtensions, type Account, type CloudAccountClient } from "./accountExtensions";
import { desktopAccountBridge, isDesktopShellTooOld } from "./desktopShellBridge";
import { hosted } from "./sharedApi";
import { isAccountCloudTarget } from "./accountMove";

export interface AccountCloud {
  origin: string;
  client: CloudAccountClient;
}

export interface AccountDeviceInfo {
  deviceId: string;
  deviceName: string;
}

type DeviceProvider = () => Promise<AccountDeviceInfo | null>;

let deviceProvider: DeviceProvider | null = null;

/** Bound by `src/editor/sync/syncManager.ts` at module init. */
export function bindAccountDeviceProvider(provider: DeviceProvider): void {
  deviceProvider = provider;
}

let cloud: Promise<AccountCloud | null> | null = null;
/** This desktop app's shell is too old (patched before 0.2.8) and has no account bridge: recorded when `accountCloud()` finds out, and settings uses it to say the full installer is needed */
let shellTooOld = false;

/**
 * The account cloud and account client configured for this desktop app (one per page). Returns null when there
 * is no account bridge (online page, dev server without a desktop shell):
 * then "Move to the cloud" takes the old route and the account UI is not shown.
 */
export function accountCloud(): Promise<AccountCloud | null> {
  if (ONLINE) return Promise.resolve(null);
  if (cloud) return cloud;
  const task = (async (): Promise<AccountCloud | null> => {
    const device = deviceProvider ? await deviceProvider() : null;
    if (!device) return null;
    let origin: string;
    try { origin = new URL((await desktopAccountBridge("configuration") as { origin: string }).origin).origin; }
    catch (error) { shellTooOld = isDesktopShellTooOld(error); return null; }
    shellTooOld = false;
    await loadAccountExtensions({ includeUi: false }).catch(() => false);
    return { origin, client: createAccountClient({ online: false, origin, device: { deviceId: device.deviceId, deviceName: device.deviceName }, native: desktopAccountBridge }) };
  })().catch(() => null);
  cloud = task;
  // Not obtained (device info not ready, no account bridge): do not remember it, ask again next time
  void task.then((value) => { if (!value && cloud === task) cloud = null; });
  return task;
}

/**
 * The shell is too old and has no account bridge (one reason `accountCloud()` returns null; the result is
 * only available after it has been asked).
 */
export function accountShellTooOld(): boolean {
  return shellTooOld;
}

/**
 * When the shell is too old: whether the cloud address entered in the UI (or the one registered for the room) refers to
 * the default account cloud.
 */
export function oldShellBlocksAccountMove(serviceUrl: string | null | undefined): boolean {
  return shellTooOld && isAccountCloudTarget(serviceUrl, hosted.DEFAULT_HOSTED_URL, hosted.DEFAULT_HOSTED_URL);
}

/** Whether the cloud address entered in the UI (or the one used for room registration) refers to the account cloud */
export function targetsAccountCloud(serviceUrl: string | null | undefined, c: AccountCloud | null): boolean {
  return !!c && isAccountCloudTarget(serviceUrl, c.origin, hosted.DEFAULT_HOSTED_URL);
}

/** The currently logged-in account (if none is in hand, fetch it once using the recovery credential in the vault); returns null if not logged in; throws if unreachable */
export async function accountCloudLogin(c: AccountCloud): Promise<Account | null> {
  return c.client.account ?? await c.client.restore();
}

/** Log in from settings (same vault as the start page login: logging in here also logs in the start page) */
export async function accountCloudSignIn(c: AccountCloud, name: string, password: string): Promise<Account> {
  return c.client.login(name, password, false);
}
