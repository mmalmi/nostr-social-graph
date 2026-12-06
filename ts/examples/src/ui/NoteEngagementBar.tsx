import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CustomEmoji } from "./CustomEmoji";
import {
  formatSatsAmount,
  formatZapAmount,
  isFiatCurrency,
  useExchangeRates,
} from "../utils/exchangeRates";
import {
  EMPTY_NOTE_ENGAGEMENT,
  formatCompactStat,
  type NoteEngagementSummary,
} from "../utils/noteParser";
import { useAppSettings } from "../utils/settings";

const QUICK_REACTIONS = ["❤️", "🔥", "😂", "🤙", "👀", "🙏"] as const;
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP_PX = 10;

export interface NoteEngagementBarProps {
  engagement?: NoteEngagementSummary;
  irisUrl: string;
  repliesOpen?: boolean;
  onToggleReplies: () => void;
  onRepost: () => void;
  onLike: (content?: string, emojiTag?: string[]) => void;
  onZap: () => void;
}

const ACTION_BTN =
  "inline-flex items-center gap-1 min-w-[34px] py-0.5 rounded-md transition-colors cursor-pointer select-none tabular-nums";

export const NoteEngagementBar: React.FC<NoteEngagementBarProps> = React.memo(
  ({
    engagement = EMPTY_NOTE_ENGAGEMENT,
    irisUrl,
    repliesOpen = false,
    onToggleReplies,
    onRepost,
    onLike,
    onZap,
  }) => {
    const settings = useAppSettings();
    const exchangeRates = useExchangeRates(settings.primaryCurrency);
    const [copied, setCopied] = useState(false);
    const [pickerPos, setPickerPos] = useState<{ top: number; left: number } | null>(null);
    const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const likeBtnRef = useRef<HTMLButtonElement | null>(null);
    const pickerRef = useRef<HTMLDivElement | null>(null);
    const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
    const suppressClickUntilRef = useRef(0);

    const cancelLongPress = () => {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      longPressStartRef.current = null;
    };

    useEffect(() => {
      return () => {
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        cancelLongPress();
      };
    }, []);

    useEffect(() => {
      if (!pickerPos) return;
      const onPointerDown = (e: PointerEvent) => {
        const target = e.target as Node | null;
        if (pickerRef.current?.contains(target) || likeBtnRef.current?.contains(target)) return;
        setPickerPos(null);
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") setPickerPos(null);
      };
      const onScroll = (e: Event) => {
        const target = e.target;
        if (
          target === document ||
          target === window ||
          (target instanceof Node && likeBtnRef.current && target.contains(likeBtnRef.current))
        ) {
          setPickerPos(null);
        }
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("scroll", onScroll, true);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown, true);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("scroll", onScroll, true);
      };
    }, [pickerPos]);

    const openQuickPicker = () => {
      const rect = likeBtnRef.current?.getBoundingClientRect();
      if (!rect) return;
      const pickerWidth = 216;
      const left = Math.max(
        8,
        Math.min(Math.round(rect.left + rect.width / 2 - pickerWidth / 2), window.innerWidth - pickerWidth - 8)
      );
      const top = rect.top > 56 ? Math.round(rect.top - 46) : Math.round(rect.bottom + 6);
      setPickerPos({ top, left });
    };

    const handleLikePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      cancelLongPress();
      longPressStartRef.current = { x: e.clientX, y: e.clientY };
      longPressTimerRef.current = setTimeout(() => {
        longPressTimerRef.current = null;
        suppressClickUntilRef.current = Date.now() + 600;
        openQuickPicker();
      }, LONG_PRESS_MS);
    };

    const handleLikePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
      const start = longPressStartRef.current;
      if (!start) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > LONG_PRESS_SLOP_PX) {
        cancelLongPress();
      }
    };

    const handleLikeContextMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      cancelLongPress();
      suppressClickUntilRef.current = Date.now() + 600;
      openQuickPicker();
    };

    const handleLikeClick = () => {
      if (Date.now() < suppressClickUntilRef.current) {
        suppressClickUntilRef.current = 0;
        return;
      }
      onLike("+");
    };

    const handleShare = async () => {
      try {
        await navigator.clipboard.writeText(irisUrl);
        setCopied(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => setCopied(false), 1600);
      } catch {
        window.open(irisUrl, "_blank", "noopener,noreferrer");
      }
    };

    const hasCustomViewerEmoji = Boolean(
      engagement.viewerReacted &&
        engagement.viewerReactionShortcode &&
        engagement.viewerReactionEmojiUrl
    );
    const viewerTextReaction =
      engagement.viewerReacted &&
      !hasCustomViewerEmoji &&
      engagement.viewerReactionContent &&
      engagement.viewerReactionContent !== "+"
        ? engagement.viewerReactionContent
        : null;

    const zapDisplayLabel =
      engagement.zapSats > 0
        ? formatZapAmount(engagement.zapSats, settings.primaryCurrency, exchangeRates, {
            stripSatSuffix: true,
          })
        : "";
    const zapFiatDetail =
      engagement.zapSats > 0 && isFiatCurrency(settings.primaryCurrency) && exchangeRates
        ? formatSatsAmount(engagement.zapSats, settings.primaryCurrency, exchangeRates)
        : null;
    const zapTitle =
      engagement.zapSats > 0
        ? `${
            zapFiatDetail && zapFiatDetail !== "—"
              ? `${zapFiatDetail} (${engagement.zapSats.toLocaleString()} sats)`
              : `${engagement.zapSats.toLocaleString()} sats`
          } from ${engagement.zapCount} ${engagement.zapCount === 1 ? "tip" : "tips"} · Send tip`
        : "Send tip";

    return (
      <div
        data-testid="note-engagement-bar"
        className="flex items-center justify-between gap-1 pt-1 mt-0.5 border-t border-slate-800/60 text-[11px] text-slate-400"
      >
        {/* Reply */}
        <button
          type="button"
          data-testid="note-reply-button"
          aria-expanded={repliesOpen}
          aria-label="Reply"
          title={`${engagement.replyCount} ${engagement.replyCount === 1 ? "reply" : "replies"}`}
          onClick={onToggleReplies}
          className={`${ACTION_BTN} ${repliesOpen ? "text-sky-400" : "hover:text-sky-400"}`}
        >
          <svg
            viewBox="0 0 18 18"
            fill="none"
            className="w-3.5 h-3.5 shrink-0"
            aria-hidden="true"
          >
            <path
              d="M1.5 5.5C1.5 4.09987 1.5 3.3998 1.77248 2.86502C2.01217 2.39462 2.39462 2.01217 2.86502 1.77248C3.3998 1.5 4.09987 1.5 5.5 1.5H12.5C13.9001 1.5 14.6002 1.5 15.135 1.77248C15.6054 2.01217 15.9878 2.39462 16.2275 2.86502C16.5 3.3998 16.5 4.09987 16.5 5.5V10C16.5 11.4001 16.5 12.1002 16.2275 12.635C15.9878 13.1054 15.6054 13.4878 15.135 13.7275C14.6002 14 13.9001 14 12.5 14H10.4031C9.88308 14 9.62306 14 9.37435 14.051C9.15369 14.0963 8.94017 14.1712 8.73957 14.2737C8.51347 14.3892 8.31043 14.5517 7.90434 14.8765L5.91646 16.4668C5.56973 16.7442 5.39636 16.8829 5.25045 16.8831C5.12356 16.8832 5.00352 16.8255 4.92436 16.7263C4.83333 16.6123 4.83333 16.3903 4.83333 15.9463V14C4.05836 14 3.67087 14 3.35295 13.9148C2.49022 13.6836 1.81635 13.0098 1.58519 12.147C1.5 11.8291 1.5 11.4416 1.5 10.6667V5.5Z"
              stroke="currentColor"
              strokeWidth="1.66667"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span data-testid="note-reply-count">{formatCompactStat(engagement.replyCount)}</span>
        </button>

        {/* Repost */}
        <button
          type="button"
          data-testid="note-repost-button"
          data-reposted={engagement.viewerReposted ? "true" : "false"}
          aria-label={engagement.viewerReposted ? "Reposted" : "Repost"}
          title={
            engagement.viewerReposted
              ? "Reposted"
              : `${engagement.repostCount} ${engagement.repostCount === 1 ? "repost" : "reposts"}`
          }
          onClick={onRepost}
          className={`${ACTION_BTN} ${
            engagement.viewerReposted ? "text-emerald-400" : "hover:text-emerald-400"
          }`}
        >
          <svg
            viewBox="0 0 22 20"
            fill="none"
            className="w-3.5 h-3.5 shrink-0"
            aria-hidden="true"
          >
            <path
              d="M1 12C1 12 1.12132 12.8492 4.63604 16.364C8.15076 19.8787 13.8492 19.8787 17.364 16.364C18.6092 15.1187 19.4133 13.5993 19.7762 12M1 12V18M1 12H7M21 8C21 8 20.8787 7.15076 17.364 3.63604C13.8492 0.12132 8.15076 0.12132 4.63604 3.63604C3.39076 4.88131 2.58669 6.40072 2.22383 8M21 8V2M21 8H15"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span data-testid="note-repost-count">{formatCompactStat(engagement.repostCount)}</span>
        </button>

        {/* Like / Reaction (click for ❤️, right-click or long-press for emoji picker) */}
        <button
          ref={likeBtnRef}
          type="button"
          data-testid="note-like-button"
          data-liked={engagement.viewerReacted ? "true" : "false"}
          aria-label={engagement.viewerReacted ? "Liked" : "Like"}
          title={
            engagement.viewerReacted
              ? "Reacted (right-click for emoji)"
              : `${engagement.reactionCount} ${
                  engagement.reactionCount === 1 ? "reaction" : "reactions"
                } (right-click for emoji)`
          }
          onClick={handleLikeClick}
          onPointerDown={handleLikePointerDown}
          onPointerMove={handleLikePointerMove}
          onPointerUp={cancelLongPress}
          onPointerCancel={cancelLongPress}
          onPointerLeave={cancelLongPress}
          onContextMenu={handleLikeContextMenu}
          className={`${ACTION_BTN} ${
            engagement.viewerReacted ? "text-rose-400" : "hover:text-rose-400"
          }`}
        >
          {hasCustomViewerEmoji ? (
            <CustomEmoji
              shortcode={engagement.viewerReactionShortcode!}
              url={engagement.viewerReactionEmojiUrl!}
              size={15}
            />
          ) : viewerTextReaction ? (
            <span
              data-testid="note-like-emoji"
              className="leading-none text-xs max-w-[3.5rem] truncate"
            >
              {viewerTextReaction}
            </span>
          ) : engagement.viewerReacted ? (
            <svg
              viewBox="0 0 19 18"
              fill="none"
              className="w-3.5 h-3.5 shrink-0"
              aria-hidden="true"
            >
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M9.49466 2.78774C7.73973 1.25408 5.14439 0.940234 3.12891 2.6623C0.948817 4.52502 0.63207 7.66213 2.35603 9.88052C3.01043 10.7226 4.28767 11.9877 5.51513 13.1462C6.75696 14.3184 7.99593 15.426 8.60692 15.9671C8.61074 15.9705 8.61463 15.9739 8.61859 15.9774C8.67603 16.0283 8.74753 16.0917 8.81608 16.1433C8.89816 16.2052 9.01599 16.2819 9.17334 16.3288C9.38253 16.3912 9.60738 16.3912 9.81656 16.3288C9.97391 16.2819 10.0917 16.2052 10.1738 16.1433C10.2424 16.0917 10.3139 16.0283 10.3713 15.9774C10.3753 15.9739 10.3792 15.9705 10.383 15.9671C10.994 15.426 12.2329 14.3184 13.4748 13.1462C14.7022 11.9877 15.9795 10.7226 16.6339 9.88052C18.3512 7.67065 18.0834 4.50935 15.8532 2.65572C13.8153 0.961905 11.2476 1.25349 9.49466 2.78774Z"
                fill="currentColor"
              />
            </svg>
          ) : (
            <svg
              viewBox="0 0 20 18"
              fill="none"
              className="w-3.5 h-3.5 shrink-0"
              aria-hidden="true"
            >
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M9.99425 3.315C8.32813 1.36716 5.54975 0.843192 3.4622 2.62683C1.37466 4.41048 1.08077 7.39264 2.72012 9.50216C4.08314 11.2561 8.2081 14.9552 9.56004 16.1525C9.7113 16.2865 9.78692 16.3534 9.87514 16.3798C9.95213 16.4027 10.0364 16.4027 10.1134 16.3798C10.2016 16.3534 10.2772 16.2865 10.4285 16.1525C11.7804 14.9552 15.9054 11.2561 17.2684 9.50216C18.9077 7.39264 18.6497 4.39171 16.5263 2.62683C14.4029 0.861954 11.6604 1.36716 9.99425 3.315Z"
                stroke="currentColor"
                strokeWidth="1.66667"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
          <span data-testid="note-like-count">{formatCompactStat(engagement.reactionCount)}</span>
        </button>

        {/* Zap / Tip */}
        <button
          type="button"
          data-testid="note-zap-button"
          data-zapped={engagement.viewerZapped ? "true" : "false"}
          aria-label="Tip"
          title={zapTitle}
          onClick={onZap}
          className={`${ACTION_BTN} ${
            engagement.viewerZapped || engagement.zapSats > 0
              ? "text-amber-400"
              : "hover:text-amber-400"
          }`}
        >
          {engagement.viewerZapped || engagement.zapSats > 0 ? (
            <svg
              viewBox="0 0 16 17"
              fill="none"
              className="w-3.5 h-3.5 shrink-0"
              aria-hidden="true"
            >
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M8.93212 1.2218C9.2036 1.33964 9.36488 1.62235 9.32818 1.91602L8.75518 6.5L12.8852 6.49999C13.0458 6.49996 13.2086 6.49993 13.3415 6.51197C13.4673 6.52336 13.708 6.55347 13.9168 6.72221C14.1559 6.91539 14.2928 7.20776 14.2882 7.51507C14.2841 7.78351 14.1531 7.98776 14.0814 8.09164C14.0055 8.20149 13.9013 8.32648 13.7984 8.44989L7.84547 15.5935C7.65601 15.8208 7.33934 15.896 7.06786 15.7782C6.79638 15.6604 6.6351 15.3776 6.6718 15.084L7.2448 10.5L3.11481 10.5C2.95415 10.5 2.79142 10.5001 2.65847 10.488C2.53273 10.4766 2.29195 10.4465 2.08314 10.2778C1.84409 10.0846 1.70715 9.79223 1.71178 9.48492C1.71583 9.21648 1.84684 9.01223 1.91859 8.90835C1.99445 8.79851 2.09866 8.67351 2.20153 8.55011C2.20663 8.54399 2.21172 8.53788 2.21681 8.53178L8.15451 1.40654C8.34397 1.17918 8.66064 1.10395 8.93212 1.2218Z"
                fill="currentColor"
              />
            </svg>
          ) : (
            <svg
              viewBox="0 0 16 20"
              fill="none"
              className="w-3.5 h-3.5 shrink-0"
              aria-hidden="true"
            >
              <path
                d="M8.8333 1.70166L1.41118 10.6082C1.12051 10.957 0.975169 11.1314 0.972948 11.2787C0.971017 11.4068 1.02808 11.5286 1.12768 11.6091C1.24226 11.7017 1.46928 11.7017 1.92333 11.7017H7.99997L7.16663 18.3683L14.5888 9.46178C14.8794 9.11297 15.0248 8.93857 15.027 8.79128C15.0289 8.66323 14.9719 8.54141 14.8723 8.46092C14.7577 8.36833 14.5307 8.36833 14.0766 8.36833H7.99997L8.8333 1.70166Z"
                stroke="currentColor"
                strokeWidth="1.66667"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
          {zapDisplayLabel && (
            <span data-testid="note-zap-amount">{zapDisplayLabel}</span>
          )}
        </button>

        {/* Share */}
        <button
          type="button"
          data-testid="note-share-button"
          aria-label={copied ? "Link copied" : "Copy link"}
          title={copied ? "Link copied" : "Copy post link"}
          onClick={() => void handleShare()}
          className={`inline-flex items-center justify-center p-0.5 rounded-md transition-colors cursor-pointer ${
            copied ? "text-emerald-400" : "hover:text-sky-400"
          }`}
        >
          {copied ? (
            <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5 shrink-0" aria-hidden="true">
              <path
                fillRule="evenodd"
                d="M16.704 5.29a1 1 0 0 1 0 1.42l-7.5 7.5a1 1 0 0 1-1.414 0l-3.5-3.5a1 1 0 1 1 1.414-1.42L8.5 12.086l6.79-6.796a1 1 0 0 1 1.414 0Z"
                clipRule="evenodd"
              />
            </svg>
          ) : (
            <svg
              viewBox="0 0 18 16"
              fill="none"
              className="w-3.5 h-3.5 shrink-0"
              aria-hidden="true"
            >
              <path
                d="M16.3261 8.50715C16.5296 8.33277 16.6313 8.24559 16.6686 8.14184C16.7013 8.05078 16.7013 7.95117 16.6686 7.86011C16.6313 7.75636 16.5296 7.66918 16.3261 7.4948L9.26719 1.44429C8.917 1.14412 8.74191 0.99404 8.59367 0.990363C8.46483 0.987167 8.34177 1.04377 8.26035 1.14367C8.16667 1.25861 8.16667 1.48923 8.16667 1.95045V5.52984C6.38777 5.84105 4.75966 6.74244 3.54976 8.09586C2.23069 9.5714 1.50103 11.4809 1.5 13.4601V13.9701C2.37445 12.9167 3.46626 12.0647 4.70063 11.4726C5.78891 10.9505 6.96535 10.6412 8.16667 10.5597V14.0515C8.16667 14.5127 8.16667 14.7433 8.26035 14.8583C8.34177 14.9582 8.46483 15.0148 8.59367 15.0116C8.74191 15.0079 8.917 14.8578 9.26719 14.5577L16.3261 8.50715Z"
                stroke="currentColor"
                strokeWidth="1.66667"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
        </button>

        {pickerPos &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={pickerRef}
              role="menu"
              aria-label="Choose reaction emoji"
              data-testid="reaction-quick-picker"
              style={{ top: pickerPos.top, left: pickerPos.left }}
              className="fixed z-50 flex items-center gap-0.5 rounded-full border glass-popover px-1.5 py-1 shadow-xl"
            >
              {QUICK_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  role="menuitem"
                  data-testid="quick-reaction-emoji"
                  aria-label={`React with ${emoji}`}
                  onClick={() => {
                    setPickerPos(null);
                    onLike(emoji === "❤️" ? "+" : emoji);
                  }}
                  className="inline-flex items-center justify-center w-8 h-8 rounded-full text-base leading-none hover:bg-slate-700/70 transition-colors cursor-pointer"
                >
                  {emoji}
                </button>
              ))}
            </div>,
            document.body
          )}
      </div>
    );
  }
);
