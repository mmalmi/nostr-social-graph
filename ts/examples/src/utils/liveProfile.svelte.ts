import { resolveDisplayName } from "./coolName";
import { requestMissingProfiles } from "./liveNostr";
import { graphClient } from "../worker/graphClient";
import type { ProfileEntry } from "../worker/protocol";

const HEX_64 = /^[0-9a-f]{64}$/;

export interface LiveProfileInput {
  pubKey: string;
  name?: string;
  nip05?: string;
  picture?: string;
  lookupIfMissing?: boolean;
}

/**
 * Svelte 5 rune helper: subscribe to live kind 0 profile updates for `pubKey` and,
 * if we don't have a real display name yet, enqueue a batched relay lookup automatically.
 */
export function useLiveProfile(getInput: () => LiveProfileInput) {
  let live = $state<ProfileEntry | undefined>(undefined);

  const pk = $derived(getInput().pubKey.toLowerCase());

  $effect(() => {
    const key = pk;
    live = graphClient.getCachedProfile(key);
    return graphClient.subscribeProfiles((profile) => {
      if (profile.pubKey === key) {
        live = profile;
      }
    });
  });

  const name = $derived(live?.name || getInput().name || "");
  const nip05 = $derived(live?.nip05 ?? getInput().nip05);
  const picture = $derived(live?.picture ?? getInput().picture);
  const resolved = $derived(resolveDisplayName(name, pk, nip05));

  $effect(() => {
    const input = getInput();
    const lookup = input.lookupIfMissing ?? true;
    if (!lookup || !resolved.isPlaceholder || !HEX_64.test(pk)) return;
    requestMissingProfiles([pk], (profile) => {
      void graphClient.upsertProfile(profile);
    });
  });

  return {
    get name() {
      return name;
    },
    get nip05() {
      return nip05;
    },
    get picture() {
      return picture;
    },
    get resolved() {
      return resolved;
    },
  };
}
