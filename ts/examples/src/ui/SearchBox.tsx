import React, { useEffect, useRef, useState } from "react";
import * as nip19 from "nostr-tools/nip19";
import { SearchIcon } from "./Icons";
import { Avatar } from "./Avatar";
import { Badge } from "./Badge";
import { formatDisplayName } from "../utils/coolName";
import { graphClient } from "../worker/graphClient";
import type { SearchHit } from "../worker/protocol";

const NOSTR_REGEX = /(?:nostr:)?((?:npub|nprofile)1[a-z0-9]{58,300})/i;
const HEX_REGEX = /^[0-9a-f]{64}$/i;
const MAX_RESULTS = 10;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodePubKeyInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (HEX_REGEX.test(trimmed)) return trimmed.toLowerCase();
  const match = trimmed.match(NOSTR_REGEX);
  if (!match) return null;
  try {
    const decoded = nip19.decode(match[1].toLowerCase());
    if (decoded.type === "npub") return decoded.data;
    if (decoded.type === "nprofile") return decoded.data.pubkey;
  } catch {
    return null;
  }
  return null;
}

function SearchBox({
  onSelect,
  profileCount,
}: {
  onSelect?: (pubKey: string) => void;
  profileCount: number;
}) {
  const [searchResults, setSearchResults] = useState<SearchHit[]>([]);
  const [activeResult, setActiveResult] = useState(0);
  const [value, setValue] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const latestQueryRef = useRef("");

  useEffect(() => {
    const v = value.trim();
    latestQueryRef.current = v;
    if (!v) {
      setSearchResults([]);
      return;
    }

    const directPubKey = decodePubKeyInput(v);
    if (directPubKey) {
      setValue("");
      setSearchResults([]);
      onSelect?.(directPubKey);
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const hits = await graphClient.search(v, MAX_RESULTS);
        if (latestQueryRef.current !== v) return;
        setActiveResult(0);
        setSearchResults(hits);
      } catch (err) {
        console.warn("Profile search failed:", err);
      }
    }, 25);

    return () => clearTimeout(timer);
  }, [value, onSelect, profileCount]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setSearchResults([]);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!searchResults.length) {
      if (e.key === "Escape" && value) setValue("");
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveResult((prev) => (prev + 1) % searchResults.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveResult((prev) => (prev - 1 + searchResults.length) % searchResults.length);
    } else if (e.key === "Escape") {
      setValue("");
      setSearchResults([]);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = searchResults[activeResult] ?? searchResults[0];
      if (item) {
        onSelect?.(item.pubKey);
        setValue("");
        setSearchResults([]);
      }
    }
  };

  const handleSelect = (pubKey: string) => {
    onSelect?.(pubKey);
    setValue("");
    setSearchResults([]);
  };

  const highlightMatch = (text: string, query: string) => {
    const safe = escapeRegex(query.trim());
    if (!safe) return text;
    const parts = text.split(new RegExp(`(${safe})`, "gi"));
    const lowerQ = query.trim().toLowerCase();
    return parts.map((part, index) =>
      part.toLowerCase() === lowerQ ? (
        <b key={index} className="text-primary">
          {part}
        </b>
      ) : (
        part
      )
    );
  };

  return (
    <div ref={containerRef} className="dropdown dropdown-open w-full relative">
      <label className="input input-bordered rounded-full flex items-center gap-2 bg-base-100 shadow-sm">
        <SearchIcon />
        <input
          type="text"
          className="grow bg-transparent focus:outline-none"
          placeholder="Search (or paste public key)"
          value={value}
          onKeyDown={handleKeyDown}
          onChange={(e) => setValue(e.target.value)}
        />
        {value ? (
          <button
            type="button"
            onClick={() => {
              setValue("");
              setSearchResults([]);
            }}
            className="btn btn-ghost btn-xs btn-circle"
            aria-label="Clear search"
          >
            ✕
          </button>
        ) : (
          profileCount > 0 && (
            <span className="text-xs text-base-content/45 hidden sm:inline">
              {profileCount.toLocaleString()} profiles
            </span>
          )
        )}
      </label>

      {searchResults.length > 0 && (
        <ul className="dropdown-content menu shadow-xl bg-base-100 border border-base-300 rounded-2xl z-30 w-full mt-1.5 p-1.5 max-h-[420px] overflow-y-auto flex-nowrap">
          {searchResults.map((result, index) => (
            <li
              key={result.pubKey}
              className={`cursor-pointer rounded-xl ${
                index === activeResult ? "bg-base-300/80" : "hover:bg-base-200"
              }`}
              onClick={() => handleSelect(result.pubKey)}
            >
              <div className="flex flex-row items-center justify-between gap-3 py-2 px-3">
                <div className="flex items-center gap-3 min-w-0">
                  <Avatar
                    width={36}
                    showBadge={false}
                    pubKey={result.pubKey}
                    name={result.name}
                    picture={result.picture}
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium truncate">
                        {highlightMatch(formatDisplayName(result.name, result.pubKey, result.nip05), value)}
                      </span>
                      <Badge
                        distance={result.distance}
                        followedByFriendsCount={result.followedByFriendsCount}
                      />
                    </div>
                    {result.nip05 && (
                      <div className="text-xs text-base-content/55 truncate">
                        {result.nip05}
                      </div>
                    )}
                  </div>
                </div>
                <div className="text-right text-xs text-base-content/55 shrink-0">
                  {result.followedByFriendsCount > 0 && (
                    <div className="text-primary font-medium">
                      {result.followedByFriendsCount} mutual
                    </div>
                  )}
                  {result.followerCount > 0 && (
                    <div>{result.followerCount.toLocaleString()} followers</div>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default SearchBox;
