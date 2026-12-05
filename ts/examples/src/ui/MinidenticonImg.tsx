import React, { useMemo } from "react";
import { minidenticon } from "minidenticons";

const svgCache = new Map<string, string>();
const MAX_CACHE = 512;

function getIdenticonUri(username: string, saturation?: number, lightness?: number): string {
  const key = `${username}|${saturation ?? ""}|${lightness ?? ""}`;
  let uri = svgCache.get(key);
  if (!uri) {
    uri = "data:image/svg+xml;utf8," + encodeURIComponent(minidenticon(username, saturation, lightness));
    if (svgCache.size >= MAX_CACHE) {
      const first = svgCache.keys().next().value;
      if (first !== undefined) svgCache.delete(first);
    }
    svgCache.set(key, uri);
  }
  return uri;
}

const MinidenticonImg: React.FC<{
  username: string;
  saturation?: number;
  lightness?: number;
  className?: string;
}> = React.memo(({ username, saturation, lightness, className }) => {
  const svgURI = useMemo(
    () => getIdenticonUri(username, saturation, lightness),
    [username, saturation, lightness]
  );
  return <img src={svgURI} alt="" className={className} decoding="async" />;
});

export default MinidenticonImg;
