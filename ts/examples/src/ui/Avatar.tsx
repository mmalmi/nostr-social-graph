import React, { useEffect, useState } from "react";
import MinidenticonImg from "./MinidenticonImg";
import ProxyImg from "./ProxyImg";
import { Badge } from "./Badge";
import { formatDisplayName } from "../utils/coolName";

export const Avatar: React.FC<{
  width?: number;
  pubKey: string;
  name?: string;
  picture?: string;
  distance?: number;
  followedByFriendsCount?: number;
  showBadge?: boolean;
  showTooltip?: boolean;
}> = React.memo(
  ({
    width = 44,
    pubKey,
    name,
    picture,
    distance,
    followedByFriendsCount,
    showBadge = true,
    showTooltip = true,
  }) => {
    const [loaded, setLoaded] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
      setLoaded(false);
      setFailed(false);
    }, [picture, pubKey]);

    const tooltip = showTooltip ? formatDisplayName(name, pubKey) : "";

    return (
      <div
        className="aspect-square rounded-full bg-base-200 flex items-center justify-center select-none relative shrink-0"
        style={{ width, height: width }}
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
          {picture && !failed && (
            <ProxyImg
              width={width}
              square={true}
              src={picture}
              alt=""
              className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${
                loaded ? "opacity-100" : "opacity-0 pointer-events-none"
              }`}
              onLoad={() => setLoaded(true)}
              onError={() => setFailed(true)}
              hideBroken={true}
            />
          )}
        </div>
      </div>
    );
  }
);
