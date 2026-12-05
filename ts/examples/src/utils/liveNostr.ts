import type { NostrListEvent, ProfileEntry } from "../worker/protocol";

const LIVE_RELAYS = [
  "wss://relay.damus.io",
  "wss://relay.primal.net",
  "wss://nos.lol",
  "wss://temp.iris.to",
];

const fetchedUsers = new Set<string>();

/**
 * Lightweight zero-dependency WebSocket fetcher for a single user's latest
 * kind 0 (profile) and kind 3 (follow list) events. Avoids bundling heavy
 * Nostr client libraries into the initial bundle and never spams relays.
 */
export function fetchUserLiveFromRelays(
  pubKey: string,
  callbacks: {
    onProfile?: (profile: ProfileEntry) => void;
    onListEvent?: (event: NostrListEvent) => void;
  }
): () => void {
  const pk = pubKey.toLowerCase();
  if (fetchedUsers.has(pk) || typeof WebSocket === "undefined") {
    return () => {};
  }
  fetchedUsers.add(pk);

  let closed = false;
  let bestKind0Ts = -1;
  let bestKind3Ts = -1;
  const sockets: WebSocket[] = [];
  const subId = `u_${pk.slice(0, 8)}`;

  const closeAll = () => {
    if (closed) return;
    closed = true;
    for (const ws of sockets) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(["CLOSE", subId]));
        }
        ws.close();
      } catch {
        // ignore
      }
    }
  };

  const timeout = setTimeout(closeAll, 4500);
  let eoseCount = 0;

  for (const url of LIVE_RELAYS) {
    try {
      const ws = new WebSocket(url);
      sockets.push(ws);
      ws.onopen = () => {
        if (closed) {
          ws.close();
          return;
        }
        ws.send(
          JSON.stringify([
            "REQ",
            subId,
            { kinds: [0, 3], authors: [pk], limit: 4 },
          ])
        );
      };
      ws.onmessage = ({ data }) => {
        if (closed || typeof data !== "string" || data.length > 256_000) return;
        try {
          const msg = JSON.parse(data);
          if (!Array.isArray(msg) || msg[1] !== subId) return;
          if (msg[0] === "EOSE") {
            ws.close();
            if (++eoseCount >= LIVE_RELAYS.length) {
              clearTimeout(timeout);
              closeAll();
            }
            return;
          }
          if (msg[0] !== "EVENT" || !msg[2]) return;
          const ev = msg[2] as {
            kind?: number;
            pubkey?: string;
            created_at?: number;
            content?: string;
            tags?: string[][];
          };
          if (ev.pubkey?.toLowerCase() !== pk || typeof ev.created_at !== "number") return;

          if (ev.kind === 0 && ev.created_at > bestKind0Ts && typeof ev.content === "string") {
            bestKind0Ts = ev.created_at;
            try {
              const parsed = JSON.parse(ev.content) as Record<string, unknown>;
              const name =
                (typeof parsed.display_name === "string" && parsed.display_name.trim()) ||
                (typeof parsed.name === "string" && parsed.name.trim()) ||
                (typeof parsed.username === "string" && parsed.username.trim()) ||
                "";
              callbacks.onProfile?.({
                pubKey: pk,
                name,
                nip05: typeof parsed.nip05 === "string" ? parsed.nip05 : undefined,
                picture: typeof parsed.picture === "string" ? parsed.picture : undefined,
                about: typeof parsed.about === "string" ? parsed.about : undefined,
                website: typeof parsed.website === "string" ? parsed.website : undefined,
              });
            } catch {
              // ignore malformed kind 0 JSON
            }
          } else if (ev.kind === 3 && ev.created_at > bestKind3Ts && Array.isArray(ev.tags)) {
            bestKind3Ts = ev.created_at;
            callbacks.onListEvent?.({
              kind: 3,
              pubkey: pk,
              created_at: ev.created_at,
              tags: ev.tags,
            });
          }
        } catch {
          // ignore malformed frame
        }
      };
      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      };
    } catch {
      // ignore invalid socket
    }
  }

  return () => {
    clearTimeout(timeout);
    closeAll();
  };
}
