import React, { CSSProperties, useEffect, useState, MouseEvent } from "react";
import { DefaultImgProxy, generateProxyUrl } from "../utils/imgproxy";

type Props = {
  src: string;
  className?: string;
  style?: CSSProperties;
  width?: number;
  square?: boolean;
  onError?: () => void;
  onLoad?: () => void;
  onClick?: (ev: MouseEvent) => void;
  alt?: string;
  hideBroken?: boolean;
  loading?: "lazy" | "eager";
  draggable?: boolean;
};

function resolveStrictProxyUrl(
  rawSrc: string,
  options: { width?: number; square?: boolean }
): string {
  const src = rawSrc.trim();
  if (!src) return "";
  const lower = src.toLowerCase();
  if (lower.startsWith("data:image/") || lower.startsWith("blob:")) {
    return src;
  }
  if (src.startsWith("/")) {
    return src.startsWith("//") ? "" : src;
  }
  let parsed: URL;
  try {
    parsed = new URL(src);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }
  if (parsed.origin === DefaultImgProxy.url) {
    return src;
  }
  return options.width
    ? generateProxyUrl(src, { width: options.width, square: options.square })
    : generateProxyUrl(src);
}

const ProxyImg: React.FC<Props> = React.memo((props) => {
  const [loadFailed, setLoadFailed] = useState(false);
  const [src, setSrc] = useState("");

  useEffect(() => {
    setLoadFailed(false);
    setSrc(
      props.src
        ? resolveStrictProxyUrl(props.src, { width: props.width, square: props.square })
        : ""
    );
  }, [props.src, props.width, props.square]);

  const handleError = () => {
    // Strictly keep imgproxy (matching iris-kit / iris-social): never fall back to raw external URLs.
    setLoadFailed(true);
    props.onError?.();
    setSrc("");
  };

  if (!src || loadFailed) {
    return null;
  }

  return (
    <img
      src={src}
      loading={props.loading ?? "lazy"}
      decoding="async"
      draggable={props.draggable}
      referrerPolicy="no-referrer"
      onError={handleError}
      onLoad={props.onLoad}
      onClick={props.onClick}
      className={props.className}
      style={props.style}
      alt={props.alt ?? ""}
    />
  );
});

export default ProxyImg;
