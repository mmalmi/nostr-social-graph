import { useEffect, useState } from "react";
import { settingsStore } from "./settings";

export type RelayConnectionState = "connected" | "connecting" | "disconnected";

export interface LiveNetworkStatus {
  active: boolean;
  p2pEnabled: boolean;
  peerCount: number;
  relayStates: Record<string, RelayConnectionState>;
}

const listeners = new Set<(status: LiveNetworkStatus) => void>();

let currentStatus: LiveNetworkStatus = {
  active: false,
  p2pEnabled: settingsStore.getState().enableP2P,
  peerCount: 0,
  relayStates: {},
};

export function publishLiveNetworkStatus(next: LiveNetworkStatus): void {
  currentStatus = next;
  for (const fn of listeners) fn(next);
}

export function getLiveNetworkStatus(): LiveNetworkStatus {
  return currentStatus;
}

export function useLiveNetworkStatus(): LiveNetworkStatus {
  const [status, setStatus] = useState<LiveNetworkStatus>(() => currentStatus);
  useEffect(() => {
    setStatus(currentStatus);
    listeners.add(setStatus);
    return () => {
      listeners.delete(setStatus);
    };
  }, []);
  return status;
}
