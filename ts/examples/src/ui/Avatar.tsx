import React, { useEffect, useState } from "react";
import MinidenticonImg from "./MinidenticonImg";
import ProxyImg from "./ProxyImg";
import { Badge } from "./Badge";
import { useLiveProfile } from "../hooks/useLiveProfile";
import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";

const loadedImgUrls = new Set<string>();
const MAX_LOADED_IMG_CACHE = 2000;

function markImgLoaded(src: string): void {
  if (loadedImgUrls.size >= MAX_LOADED_IMG_CACHE) {
    const oldest = loadedImgUrls.values().next().value;
    if (oldest !== undefined) loadedImgUrls.delete(oldest);
  }
  loadedImgUrls.add(src);
}

export const Avatar: React.FC<{
  width?: number;
  pubKey: string;
  name?: string;
  nip05?: string;
  picture?: string;
  distance?: number;
  followedByFriendsCount?: number;
  showBadge?: boolean;
  showTooltip?: boolean;
  lookupIfMissing?: boolean;
  highlightInGraph?: boolean;
}> = React.memo(
  ({
    width = 44,
    pubKey,
    name,
    nip05,
    picture,
    distance,
    followedByFriendsCount,
    showBadge = true,
    showTooltip = true,
    lookupIfMissing = true,
    highlightInGraph = true,
  }) => {
    const { picture: effectivePicture, resolved } = useLiveProfile(
      pubKey,
      { name, nip05, picture },
      lookupIfMissing
    );
    const [loadedSrc, setLoadedSrc] = useState<string | null>(() =>
      effectivePicture && loadedImgUrls.has(effectivePicture) ? effectivePicture : null
    );
    const [failedSrc, setFailedSrc] = useState<string | null>(null);

    const isLoaded =
      Boolean(effectivePicture) &&
      (loadedSrc === effectivePicture || loadedImgUrls.has(effectivePicture!));
    const isFailed = Boolean(effectivePicture) && failedSrc === effectivePicture;
    const tooltip = showTooltip
      ? distance !== undefined && distance < 1000
        ? `${resolved.text} (${distance}°)`
        : resolved.text
      : "";

    useEffect(() => {
      if (!highlightInGraph) return;
      return () => clearHoveredGraphUser(pubKey);
    }, [pubKey, highlightInGraph]);

    return (
      <div
        className="aspect-square rounded-full bg-base-200 flex items-center justify-center select-none relative shrink-0"
        style={{ width, height: width }}
        onMouseEnter={highlightInGraph ? () => setHoveredGraphUser(pubKey) : undefined}
        onMouseLeave={highlightInGraph ? () => clearHoveredGraphUser(pubKey) : undefined}
      >
        {showBadge && distance !== undefined && distance <= 2 && (
          <Badge
            distance={distance}
            followedByFriendsCount={followedByFriendsCount}
            className="absolute top-0 right-0 z-10 translate-x-1/4 -translate-y-1/4"
          />
        )}
        <div
          className="w-full h-full rounded-full overflow-hidden aspect-square not-prose relative"
          title={tooltip}
        >
          <MinidenticonImg username={pubKey} className="w-full h-full object-cover" />
          {effectivePicture && !isFailed && (
            <ProxyImg
              key={effectivePicture}
              width={width}
              square={true}
              src={effectivePicture}
              alt=""
              className={`absolute inset-0 w-full h-full object-cover ${
                isLoaded ? "opacity-100" : "opacity-0 pointer-events-none transition-opacity duration-150"
              }`}
              onLoad={() => {
                markImgLoaded(effectivePicture);
                setLoadedSrc(effectivePicture);
              }}
              onError={() => setFailedSrc(effectivePicture)}
              hideBroken={true}
            />
          )}
        </div>
      </div>
    );
  }
);
