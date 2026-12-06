import {
  applySharedLoginFlag,
  createSharedLoginClient,
  DEFAULT_SHARED_LOGIN_ORIGIN,
  getSharedLoginBackupUrl,
  isSharedLoginEnabled as isSharedLoginEnabledCore,
  isSharedLoginUnavailableError,
  readSharedLoginSelection,
  writeSharedLoginSelection,
  type SharedLoginAccount,
  type SharedLoginClient,
  type SharedLoginSelection,
  type SharedLoginStorage,
} from "@iris/identity/sharedLogin";

export {
  getSharedLoginBackupUrl,
  isSharedLoginUnavailableError,
  readSharedLoginSelection,
  writeSharedLoginSelection,
  type SharedLoginAccount,
  type SharedLoginSelection,
};

let client: SharedLoginClient | null = null;

function readConfiguredSharedLoginOrigin(): string | undefined {
  const configured = import.meta.env?.VITE_IRIS_LOGIN_ORIGIN;
  return typeof configured === "string" && configured.trim().length > 0
    ? configured.trim()
    : undefined;
}

function hasConfiguredSharedLoginOrigin(): boolean {
  return readConfiguredSharedLoginOrigin() !== undefined;
}

export function getSharedLoginOrigin(): string {
  return readConfiguredSharedLoginOrigin() ?? DEFAULT_SHARED_LOGIN_ORIGIN;
}

export function isSharedLoginEnabled(storage?: SharedLoginStorage | null): boolean {
  return isSharedLoginEnabledCore(storage, {
    defaultEnabled: hasConfiguredSharedLoginOrigin() ? true : undefined,
  });
}

export function initSharedLoginFlag(): boolean {
  const href =
    typeof window !== "undefined" && typeof window.location?.href === "string"
      ? window.location.href
      : "";
  const result = applySharedLoginFlag({
    href,
    defaultEnabled: hasConfiguredSharedLoginOrigin() ? true : undefined,
  });
  if (!result.enabled) {
    destroySharedLoginClient();
  }
  return result.enabled;
}

export function getSharedLoginClient(): SharedLoginClient {
  if (!isSharedLoginEnabled()) {
    throw new Error("Shared login is disabled.");
  }
  if (!client) {
    client = createSharedLoginClient({
      origin: getSharedLoginOrigin(),
    });
  }
  return client;
}

export function destroySharedLoginClient(): void {
  if (client) {
    client.destroy();
    client = null;
  }
}
