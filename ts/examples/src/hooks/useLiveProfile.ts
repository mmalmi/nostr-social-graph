import { useEffect, useState } from "react";
import { resolveDisplayName } from "../utils/coolName";
import { requestMissingProfiles } from "../utils/liveNostr";
import { graphClient } from "../worker/graphClient";
import type { ProfileEntry } from "../worker/protocol";

const HEX_64 = /^[0-9a-f]{64}$/;

export interface LiveProfileInitial {
  name?: string;
  nip05?: string;
  picture?: string;
}

export interface ResolvedLiveProfile {
  name: string;
  nip05?: string;
  picture?: string;
  resolved: { text: string; isPlaceholder: boolean };
}

/**
 * Subscribe to live kind 0 profile updates for `pubKey` and, if we don't have
 * a real display name yet, enqueue a batched relay lookup automatically.
 */
export function useLiveProfile(
  pubKey: string,
  initial?: LiveProfileInitial,
  lookupIfMissing = true
): ResolvedLiveProfile {
  const pk = pubKey.toLowerCase();
  const [live, setLive] = useState<ProfileEntry | undefined>(() =>
    graphClient.getCachedProfile(pk)
  );

  useEffect(() => {
    setLive(graphClient.getCachedProfile(pk));
    return graphClient.subscribeProfiles((profile) => {
      if (profile.pubKey === pk) {
        setLive(profile);
      }
    });
  }, [pk]);

  const name = live?.name || initial?.name || "";
  const nip05 = live?.nip05 ?? initial?.nip05;
  const picture = live?.picture ?? initial?.picture;
  const resolved = resolveDisplayName(name, pk, nip05);

  useEffect(() => {
    if (!lookupIfMissing || !resolved.isPlaceholder || !HEX_64.test(pk)) return;
    requestMissingProfiles([pk], (profile) => {
      void graphClient.upsertProfile(profile);
    });
  }, [pk, lookupIfMissing, resolved.isPlaceholder]);

  return { name, nip05, picture, resolved };
}
