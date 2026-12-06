import { readable, writable, type Writable } from "svelte/store";
import { authStore, type AuthSnapshot } from "./auth";
import { settingsStore, type GraphAppSettings } from "./settings";
import {
  getLiveNetworkStatus,
  subscribeLiveNetworkStatus,
  type LiveNetworkStatus,
} from "./liveNetworkStatus";
import {
  getExchangeRatesSnapshot,
  subscribeExchangeRates,
  type ExchangeRateSnapshot,
} from "./exchangeRates";
import { graphClient } from "../worker/graphClient";
import type { GraphStatusSnapshot } from "../worker/protocol";

export const authState = readable<AuthSnapshot>(authStore.getSnapshot(), (set) => {
  set(authStore.getSnapshot());
  return authStore.subscribe(set);
});

export const appSettings = readable<GraphAppSettings>(settingsStore.getState(), (set) => {
  set(settingsStore.getState());
  return settingsStore.subscribe(set);
});

export const liveNetworkState = readable<LiveNetworkStatus>(getLiveNetworkStatus(), (set) => {
  set(getLiveNetworkStatus());
  return subscribeLiveNetworkStatus(set);
});

export const exchangeRateState = readable<ExchangeRateSnapshot | null>(
  getExchangeRatesSnapshot(),
  (set) => {
    set(getExchangeRatesSnapshot());
    return subscribeExchangeRates(set);
  }
);

export const graphStatus = readable<GraphStatusSnapshot>(graphClient.getStatus(), (set) => {
  set(graphClient.getStatus());
  return graphClient.subscribe(set);
});

export function createLocalStorageStore<T>(key: string, initialValue: T): Writable<T> {
  let initial = initialValue;
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw !== null) {
        try {
          initial = JSON.parse(raw) as T;
        } catch {
          // Support legacy unquoted string values stored directly.
          initial = raw as unknown as T;
        }
      }
    } catch {
      initial = initialValue;
    }
  }

  const store = writable<T>(initial);

  const persist = (val: T) => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(key, JSON.stringify(val));
    } catch {
      // ignore storage quota errors
    }
  };

  return {
    subscribe: store.subscribe,
    set(value: T) {
      persist(value);
      store.set(value);
    },
    update(updater: (value: T) => T) {
      store.update((prev) => {
        const next = updater(prev);
        persist(next);
        return next;
      });
    },
  };
}
