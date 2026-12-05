import React from "react";
import { Avatar } from "./Avatar";
import type { ProfileEntry } from "../worker/protocol";

export const AvatarGroup: React.FC<{
  profiles: ProfileEntry[];
  avatarWidth?: number;
}> = React.memo(({ profiles, avatarWidth = 22 }) => (
  <div className="flex overflow-hidden shrink-0">
    {profiles.map((p, index) => (
      <div
        className={`shrink-0 ${index > 0 ? "-ml-2" : ""}`}
        key={p.pubKey}
        style={{ zIndex: profiles.length - index }}
      >
        <Avatar
          showBadge={false}
          pubKey={p.pubKey}
          name={p.name}
          picture={p.picture}
          width={avatarWidth}
        />
      </div>
    ))}
  </div>
));
