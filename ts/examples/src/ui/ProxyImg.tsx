import React, { CSSProperties, useEffect, useState, MouseEvent } from "react";
import { generateProxyUrl } from "../utils/imgproxy";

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
};

const safeOrigins = [
  "data:image",
  "https://imgur.com/",
  "https://i.imgur.com/",
  "https://imgproxy.iris.to/",
];

const shouldSkipProxy = (url: string) => safeOrigins.some((origin) => url.startsWith(origin));

const ProxyImg: React.FC<Props> = React.memo((props) => {
  const [proxyFailed, setProxyFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [src, setSrc] = useState("");

  useEffect(() => {
    setProxyFailed(false);
    setLoadFailed(false);
    let mySrc = props.src;
    if (
      props.src &&
      !props.src.startsWith("data:image") &&
      (!shouldSkipProxy(props.src) || props.width)
    ) {
      mySrc = props.width
        ? generateProxyUrl(props.src, { width: props.width, square: props.square })
        : generateProxyUrl(props.src);
    }
    setSrc(mySrc);
  }, [props.src, props.width, props.square]);

  const handleError = () => {
    if (proxyFailed) {
      setLoadFailed(true);
      props.onError?.();
      setSrc("");
    } else {
      setProxyFailed(true);
      setSrc(props.src);
    }
  };

  if (!src || loadFailed || (props.hideBroken && (proxyFailed || loadFailed))) {
    return null;
  }

  return (
    <img
      src={src}
      loading="lazy"
      decoding="async"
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
