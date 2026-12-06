import {
  createSharedLoginAppHelper,
  getSharedLoginBackupUrl,
  isSharedLoginUnavailableError,
  readSharedLoginSelection,
  SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
  writeSharedLoginSelection,
  type SharedLoginAccount,
  type SharedLoginAppHelper,
  type SharedLoginClient,
  type SharedLoginRemoteSignerSession,
  type SharedLoginSelection,
  type SharedLoginStartupResolution,
  type SharedLoginStorage,
} from "@iris/identity/sharedLogin";

export {
  getSharedLoginBackupUrl,
  isSharedLoginUnavailableError,
  readSharedLoginSelection,
  SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
  writeSharedLoginSelection,
  type SharedLoginAccount,
  type SharedLoginAppHelper,
  type SharedLoginClient,
  type SharedLoginRemoteSignerSession,
  type SharedLoginSelection,
  type SharedLoginStartupResolution,
};

function readConfiguredSharedLoginOrigin(): string | undefined {
  const configured = import.meta.env?.VITE_IRIS_LOGIN_ORIGIN;
  return typeof configured === "string" && configured.trim().length > 0
    ? configured.trim()
    : undefined;
}

function createDefaultHelper(): SharedLoginAppHelper {
  return createSharedLoginAppHelper({
    origin: readConfiguredSharedLoginOrigin(),
  });
}

export let sharedLogin: SharedLoginAppHelper = createDefaultHelper();

export function setSharedLoginForTests(next: SharedLoginAppHelper | null): void {
  sharedLogin.destroy();
  sharedLogin = next ?? createDefaultHelper();
}

export function getSharedLoginOrigin(): string {
  return sharedLogin.getOrigin();
}

export function isSharedLoginEnabled(storage?: SharedLoginStorage | null): boolean {
  return sharedLogin.isEnabled(storage);
}

export function initSharedLoginFlag(): boolean {
  const href =
    typeof window !== "undefined" && typeof window.location?.href === "string"
      ? window.location.href
      : "";
  return sharedLogin.initFlag({ href });
}

export function getSharedLoginClient(): SharedLoginClient {
  return sharedLogin.getClient();
}

export function destroySharedLoginClient(): void {
  sharedLogin.destroy();
}
