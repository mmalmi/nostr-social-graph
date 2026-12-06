import React, { CSSProperties, useEffect, useMemo, useRef, useState, MouseEvent } from "react";
import { blurhashToDataUrl, rememberLoadedImageThumbnail } from "../utils/blurhash";
import { DefaultImgProxy, generateProxyUrl } from "../utils/imgproxy";

type Props = {
  src: string;
  className?: string;
  style?: CSSProperties;
  width?: number;
  square?: boolean;
  blurhash?: string;
  mediaWidth?: number;
  mediaHeight?: number;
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
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const resolvedSrc = useMemo(
    () =>
      props.src
        ? resolveStrictProxyUrl(props.src, { width: props.width, square: props.square })
        : "",
    [props.src, props.width, props.square]
  );

  const blurhashUrl = useMemo(
    () =>
      props.blurhash
        ? blurhashToDataUrl(props.blurhash, props.mediaWidth, props.mediaHeight)
        : null,
    [props.blurhash, props.mediaWidth, props.mediaHeight]
  );

  const onLoadRef = useRef(props.onLoad);
  onLoadRef.current = props.onLoad;

  useEffect(() => {
    setLoadFailed(false);
    const el = imgRef.current;
    if (el && resolvedSrc && el.complete && el.naturalWidth > 0) {
      rememberLoadedImageThumbnail(props.src, {
        src: resolvedSrc,
        width: el.naturalWidth,
        height: el.naturalHeight,
        square: Boolean(props.square),
      });
      setLoaded(true);
      onLoadRef.current?.();
    } else {
      setLoaded(false);
    }
  }, [props.src, resolvedSrc, props.square]);

  const handleLoad = (ev: React.SyntheticEvent<HTMLImageElement>) => {
    const img = ev.currentTarget;
    if (resolvedSrc && img.naturalWidth > 0 && img.naturalHeight > 0) {
      rememberLoadedImageThumbnail(props.src, {
        src: resolvedSrc,
        width: img.naturalWidth,
        height: img.naturalHeight,
        square: Boolean(props.square),
      });
    }
    setLoaded(true);
    props.onLoad?.();
  };

  const handleError = () => {
    // Strictly keep imgproxy (matching iris-kit / iris-social): never fall back to raw external URLs.
    setLoadFailed(true);
    props.onError?.();
  };

  if (!resolvedSrc || loadFailed) {
    return null;
  }

  const mergedStyle: CSSProperties | undefined =
    !loaded && blurhashUrl
      ? {
          ...props.style,
          backgroundImage: `url(${blurhashUrl})`,
          backgroundSize: "cover",
          backgroundPosition: "center",
          ...(props.mediaWidth && props.mediaHeight && !props.style?.aspectRatio
            ? { aspectRatio: `${props.mediaWidth} / ${props.mediaHeight}` }
            : {}),
        }
      : props.style;

  return (
    <img
      ref={imgRef}
      src={resolvedSrc}
      loading={props.loading ?? "lazy"}
      decoding="async"
      draggable={props.draggable}
      referrerPolicy="no-referrer"
      onError={handleError}
      onLoad={handleLoad}
      onClick={props.onClick}
      className={props.className}
      style={mergedStyle}
      alt={props.alt ?? ""}
    />
  );
});

export default ProxyImg;
