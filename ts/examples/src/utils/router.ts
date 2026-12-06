import { readable } from "svelte/store";

export type NavigationType = "PUSH" | "REPLACE" | "POP";

export interface RouteState {
  pathname: string;
  key: string;
  navigationType: NavigationType;
  paramSelectedUser: string | undefined;
}

const RAW_BASE = (import.meta.env.BASE_URL || "/").replace(/\/+$/, "");

let keyCounter = 0;
function nextRouteKey(): string {
  keyCounter += 1;
  return `r-${Date.now().toString(36)}-${keyCounter}`;
}

export function routerHref(appPath: string): string {
  const normalized = appPath.startsWith("/") ? appPath : `/${appPath}`;
  if (!RAW_BASE) return normalized;
  return normalized === "/" ? `${RAW_BASE}/` : `${RAW_BASE}${normalized}`;
}

function stripBase(rawPathname: string): string {
  let path = rawPathname || "/";
  if (RAW_BASE && (path === RAW_BASE || path.startsWith(`${RAW_BASE}/`))) {
    path = path.slice(RAW_BASE.length) || "/";
  }
  return path.startsWith("/") ? path : `/${path}`;
}

export function extractSelectedUser(appPath: string): string | undefined {
  const trimmed = appPath.replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed.includes("/")) return undefined;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function readWindowRoute(navigationType: NavigationType): RouteState {
  if (typeof window === "undefined") {
    return { pathname: "/", key: "ssr", navigationType, paramSelectedUser: undefined };
  }
  const pathname = stripBase(window.location.pathname);
  const existingKey =
    window.history.state && typeof window.history.state.__irisRouteKey === "string"
      ? (window.history.state.__irisRouteKey as string)
      : null;
  let key = existingKey;
  if (!key) {
    key = nextRouteKey();
    try {
      window.history.replaceState(
        { ...(window.history.state && typeof window.history.state === "object" ? window.history.state : {}), __irisRouteKey: key },
        "",
        window.location.href
      );
    } catch {
      // ignore restricted history environments
    }
  }
  return {
    pathname,
    key,
    navigationType,
    paramSelectedUser: extractSelectedUser(pathname),
  };
}

let currentRoute: RouteState = readWindowRoute("POP");
const routeListeners = new Set<(state: RouteState) => void>();

function emitRoute(next: RouteState): void {
  currentRoute = next;
  for (const fn of routeListeners) fn(next);
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    emitRoute(readWindowRoute("POP"));
  });
}

export const router = readable<RouteState>(currentRoute, (set) => {
  set(currentRoute);
  routeListeners.add(set);
  return () => {
    routeListeners.delete(set);
  };
});

export function getRouteState(): RouteState {
  return currentRoute;
}

export function navigate(to: string | number, options?: { replace?: boolean }): void {
  if (typeof window === "undefined") return;
  if (typeof to === "number") {
    window.history.go(to);
    return;
  }
  const normalized = to.startsWith("/") ? to : `/${to}`;
  const fullUrl = routerHref(normalized);
  const replace = Boolean(options?.replace);
  const key = replace ? currentRoute.key : nextRouteKey();
  try {
    if (replace) {
      window.history.replaceState({ __irisRouteKey: key }, "", fullUrl);
    } else {
      window.history.pushState({ __irisRouteKey: key }, "", fullUrl);
    }
  } catch {
    // ignore
  }
  emitRoute({
    pathname: normalized,
    key,
    navigationType: replace ? "REPLACE" : "PUSH",
    paramSelectedUser: extractSelectedUser(normalized),
  });
}

export function routeLink(node: HTMLAnchorElement, appPath?: string) {
  let currentPath = appPath;

  const onClick = (e: MouseEvent) => {
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      (node.target && node.target !== "_self")
    ) {
      return;
    }
    const targetPath = currentPath ?? stripBase(new URL(node.href, window.location.href).pathname);
    e.preventDefault();
    navigate(targetPath);
  };

  node.addEventListener("click", onClick);
  return {
    update(nextPath?: string) {
      currentPath = nextPath;
    },
    destroy() {
      node.removeEventListener("click", onClick);
    },
  };
}
