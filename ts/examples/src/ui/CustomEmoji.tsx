import React, { useState } from "react";
import ProxyImg from "./ProxyImg";
import type { ReactionDisplay } from "../utils/noteParser";

export const CustomEmoji: React.FC<{
  shortcode: string;
  url: string;
  size?: number;
  className?: string;
}> = React.memo(({ shortcode, url, size = 16, className = "" }) => {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const label = `:${shortcode}:`;

  if (failedSrc === url) {
    return (
      <span
        data-testid="custom-emoji-fallback"
        role="img"
        aria-label={label}
        title={label}
        className={`inline-block max-w-[4.5rem] truncate text-[10px] leading-none text-slate-300 ${className}`}
      >
        {label}
      </span>
    );
  }

  return (
    <span
      data-testid="custom-emoji"
      data-shortcode={shortcode}
      title={label}
      style={{ width: size, height: size }}
      className={`inline-flex items-center justify-center shrink-0 align-middle ${className}`}
    >
      <ProxyImg
        src={url}
        width={Math.max(24, size * 2)}
        square={false}
        alt={label}
        className="w-full h-full object-contain block"
        onError={() => setFailedSrc(url)}
      />
    </span>
  );
});

export const ReactionGlyph: React.FC<{
  reaction: ReactionDisplay;
  size?: number;
  heartClassName?: string;
}> = React.memo(({ reaction, size = 14, heartClassName = "text-rose-400" }) => {
  if (reaction.kind === "custom-emoji") {
    return <CustomEmoji shortcode={reaction.shortcode} url={reaction.url} size={size} />;
  }
  if (reaction.kind === "text") {
    return (
      <span
        data-testid="reaction-emoji-text"
        className="inline-block max-w-[4.5rem] truncate leading-none text-[12px]"
        title={reaction.text}
      >
        {reaction.text}
      </span>
    );
  }
  return (
    <svg
      viewBox="0 0 20 20"
      fill="currentColor"
      style={{ width: size, height: size }}
      className={`shrink-0 ${heartClassName}`}
      aria-hidden="true"
    >
      <path d="M9.653 16.915l-.005-.003-.019-.01a20.759 20.759 0 01-1.162-.682 22.045 22.045 0 01-2.582-1.9C4.045 12.733 2 10.352 2 7.5a4.5 4.5 0 018-2.828A4.5 4.5 0 0118 7.5c0 2.852-2.044 5.233-3.885 6.82a22.049 22.049 0 01-3.744 2.582l-.019.01-.005.003h-.002a.739.739 0 01-.69.001l-.002-.001z" />
    </svg>
  );
});
