import React from "react";
import { useLiveProfile } from "../hooks/useLiveProfile";

export interface UserNameProps {
  pubKey: string;
  name?: string;
  nip05?: string;
  className?: string;
  realClassName?: string;
  placeholderClassName?: string;
  showTitle?: boolean;
  lookupIfMissing?: boolean;
  renderText?: (text: string, isPlaceholder: boolean) => React.ReactNode;
}

/**
 * Displays a user's Nostr display name (or italic generated placeholder) and
 * automatically requests their kind 0 profile from relays if missing locally.
 */
export const UserName: React.FC<UserNameProps> = React.memo(
  ({
    pubKey,
    name,
    nip05,
    className = "",
    realClassName = "font-medium text-slate-100",
    placeholderClassName = "italic font-normal text-slate-400",
    showTitle = false,
    lookupIfMissing = true,
    renderText,
  }) => {
    const { resolved } = useLiveProfile(pubKey, { name, nip05 }, lookupIfMissing);
    const toneClass = resolved.isPlaceholder ? placeholderClassName : realClassName;
    const title = showTitle
      ? resolved.isPlaceholder
        ? `${resolved.text} (generated placeholder name)`
        : resolved.text
      : undefined;

    return (
      <span className={`${className} ${toneClass}`.trim()} title={title}>
        {renderText ? renderText(resolved.text, resolved.isPlaceholder) : resolved.text}
      </span>
    );
  }
);
