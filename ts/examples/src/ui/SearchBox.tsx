import React, { useEffect, useRef, useState } from "react";
import * as nip19 from "nostr-tools/nip19";
import { SearchIcon } from "./Icons";
import { Avatar } from "./Avatar";
import { Badge } from "./Badge";
import { resolveDisplayName } from "../utils/coolName";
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
  menuOpen = false,
  onToggleMenu,
  onBrandClick,
}: {
  onSelect?: (pubKey: string) => void;
  profileCount: number;
  menuOpen?: boolean;
  onToggleMenu?: () => void;
  onBrandClick?: () => void;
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
        <b key={index} className="text-violet-300 font-semibold">
          {part}
        </b>
      ) : (
        part
      )
    );
  };

  return (
    <div ref={containerRef} className="relative w-full pointer-events-auto">
      <div className="flex items-center gap-1.5 h-11 md:h-12 rounded-full bg-[#0e1322]/92 border border-slate-700/80 shadow-xl backdrop-blur-xl px-1.5 focus-within:border-violet-500/75 transition-colors">
        {onToggleMenu && (
          <button
            type="button"
            onClick={onToggleMenu}
            className={`inline-flex items-center justify-center w-8 h-8 md:w-9 md:h-9 rounded-full shrink-0 transition-colors cursor-pointer ${
              menuOpen
                ? "bg-violet-600/30 text-violet-200"
                : "text-slate-300 hover:bg-slate-800/90 hover:text-white"
            }`}
            aria-label={menuOpen ? "Close menu" : "Explore and dataset menu"}
            title={menuOpen ? "Close menu" : "Explore & dataset stats"}
          >
            {menuOpen ? (
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
              </svg>
            ) : (
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                <path
                  fillRule="evenodd"
                  d="M2 4.75A.75.75 0 012.75 4h14.5a.75.75 0 010 1.5H2.75A.75.75 0 012 4.75zm0 5A.75.75 0 012.75 9h14.5a.75.75 0 010 1.5H2.75A.75.75 0 012 9.75zm0 5a.75.75 0 01.75-.75h14.5a.75.75 0 010 1.5H2.75a.75.75 0 01-.75-.75z"
                  clipRule="evenodd"
                />
              </svg>
            )}
          </button>
        )}

        <button
          type="button"
          onClick={onBrandClick}
          className="inline-flex items-center justify-center w-7 h-7 rounded-full shrink-0 hover:opacity-85 transition-opacity cursor-pointer"
          title="Nostr Social Graph"
          aria-label="Nostr Social Graph home"
        >
          <img
            src={`${import.meta.env.BASE_URL}favicon.svg`}
            alt=""
            className="w-6 h-6 shrink-0"
          />
        </button>

        <input
          type="text"
          className="flex-1 min-w-0 bg-transparent text-sm text-slate-100 placeholder:text-slate-400 focus:outline-none px-1"
          placeholder={
            profileCount > 0
              ? `Search ${profileCount >= 1000 ? `${Math.round(profileCount / 1000)}k` : profileCount} profiles or npub…`
              : "Search Nostr or paste npub…"
          }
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
            className="inline-flex items-center justify-center w-7 h-7 mr-0.5 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
            aria-label="Clear search"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        ) : (
          <span className="inline-flex items-center justify-center w-7 h-7 mr-0.5 text-slate-400 shrink-0 pointer-events-none">
            <SearchIcon />
          </span>
        )}
      </div>

      {searchResults.length > 0 && (
        <ul className="absolute left-0 right-0 top-full mt-2 rounded-2xl bg-[#0e1322]/96 border border-slate-700/85 shadow-2xl backdrop-blur-xl z-50 p-1.5 max-h-[min(60dvh,420px)] overflow-y-auto flex flex-col gap-0.5">
          {searchResults.map((result, index) => {
            const resolved = resolveDisplayName(result.name, result.pubKey, result.nip05);
            return (
              <li
                key={result.pubKey}
                className={`cursor-pointer rounded-xl transition-colors ${
                  index === activeResult ? "bg-slate-800/95" : "hover:bg-slate-800/65"
                }`}
                onClick={() => handleSelect(result.pubKey)}
              >
                <div className="flex flex-row items-center justify-between gap-3 py-2 px-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Avatar
                      width={34}
                      showBadge={false}
                      pubKey={result.pubKey}
                      name={result.name}
                      picture={result.picture}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`truncate text-sm ${
                            resolved.isPlaceholder
                              ? "italic font-normal text-slate-400"
                              : "font-medium text-slate-100"
                          }`}
                        >
                          {highlightMatch(resolved.text, value)}
                        </span>
                        <Badge
                          distance={result.distance}
                          followedByFriendsCount={result.followedByFriendsCount}
                        />
                      </div>
                      {result.nip05 && (
                        <div className="text-xs text-slate-400 truncate">
                          {result.nip05}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="text-right text-[11px] text-slate-400 shrink-0">
                    {result.followedByFriendsCount > 0 && (
                      <div className="text-violet-300 font-medium">
                        {result.followedByFriendsCount} mutual
                      </div>
                    )}
                    {result.followerCount > 0 && (
                      <div>{result.followerCount.toLocaleString()} followers</div>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export default SearchBox;
