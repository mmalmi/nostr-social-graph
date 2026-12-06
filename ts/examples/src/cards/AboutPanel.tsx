import React from "react";

const LINKS = [
  {
    id: "git-iris",
    title: "git.iris.to",
    subtitle: "Decentralized git repository",
    href: "https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/nostr-social-graph",
    icon: (
      <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
        <path
          fillRule="evenodd"
          d="M10.464 2.156a.75.75 0 0 0-.928 0l-7 5.5a.75.75 0 0 0 0 1.18l7 5.5a.75.75 0 0 0 .928 0l7-5.5a.75.75 0 0 0 0-1.18l-7-5.5ZM3.702 12.164a.75.75 0 0 0-.928 1.178l6.762 5.313a.75.75 0 0 0 .928 0l6.762-5.313a.75.75 0 1 0-.928-1.178L10 17.114l-6.298-4.95Z"
          clipRule="evenodd"
        />
      </svg>
    ),
  },
  {
    id: "github",
    title: "GitHub",
    subtitle: "mmalmi/nostr-social-graph",
    href: "https://github.com/mmalmi/nostr-social-graph",
    icon: (
      <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
        <path
          fillRule="evenodd"
          d="M10 1.75A8.25 8.25 0 0 0 7.39 17.83c.41.07.56-.18.56-.4 0-.2-.01-.85-.01-1.54-2.06.38-2.6-.5-2.76-.97-.09-.24-.49-.97-.84-1.16-.29-.16-.7-.54-.01-.55.65-.01 1.11.6 1.26.84.74 1.24 1.92.89 2.39.68.07-.53.29-.89.52-1.1-1.83-.21-3.74-.91-3.74-4.06 0-.9.32-1.64.84-2.22-.08-.21-.37-1.05.08-2.18 0 0 .69-.22 2.27.85a7.7 7.7 0 0 1 4.12 0c1.58-1.07 2.27-.85 2.27-.85.45 1.13.16 1.97.08 2.18.52.58.84 1.31.84 2.22 0 3.16-1.92 3.85-3.75 4.06.3.26.56.75.56 1.52 0 1.1-.01 1.98-.01 2.26 0 .22.15.48.57.4A8.25 8.25 0 0 0 10 1.75Z"
          clipRule="evenodd"
        />
      </svg>
    ),
  },
  {
    id: "stack-iris",
    title: "stack.iris.to",
    subtitle: "Decentralize everything",
    href: "https://stack.iris.to",
    icon: (
      <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
        <path d="M10.868 2.884c-.321-.772-1.415-.772-1.736 0l-1.83 4.401-4.753.381c-.833.067-1.171 1.107-.536 1.651l3.62 3.102-1.106 4.637c-.194.813.691 1.456 1.405 1.02L10 15.591l4.069 2.485c.713.436 1.598-.207 1.404-1.02l-1.106-4.637 3.62-3.102c.635-.544.297-1.584-.536-1.65l-4.752-.382-1.831-4.401Z" />
      </svg>
    ),
  },
] as const;

export const AboutPanel: React.FC = () => (
  <div data-testid="about-panel" className="flex flex-col gap-4">
    <div className="flex items-center gap-3 px-0.5">
      <img
        src={`${import.meta.env.BASE_URL}icon-192.png`}
        alt=""
        width={40}
        height={40}
        className="w-10 h-10 rounded-xl shadow-md shrink-0"
      />
      <div className="min-w-0">
        <div className="text-sm font-bold text-white leading-tight">Nostr Social Graph</div>
        <div className="text-xs text-slate-400">Nostr&apos;s decentralized web of trust</div>
      </div>
    </div>

    <div className="rounded-2xl glass-card p-3.5 flex flex-col gap-2.5 text-xs leading-relaxed text-slate-200/90">
      <p>
        The social graph is Nostr&apos;s superpower: an open, portable web of trust built from
        public follow and mute lists — with no central moderators or opaque algorithms.
      </p>
      <p>
        By measuring follow distance from your own perspective, apps can filter spam, rank
        discovery, and decentralize moderation while keeping you in control of what you see.
      </p>
    </div>

    <div className="flex flex-col gap-1.5">
      <div className="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
        Code &amp; Ecosystem
      </div>
      <div className="rounded-2xl glass-card divide-y divide-slate-800/75 overflow-hidden">
        {LINKS.map((item) => (
          <a
            key={item.id}
            data-testid={`about-link-${item.id}`}
            href={item.href}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between gap-3 px-3 py-2.5 hover:bg-slate-800/45 transition-colors group"
          >
            <span className="flex items-center gap-2.5 min-w-0">
              <span className="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-violet-500/15 border border-violet-400/25 text-violet-200 shrink-0">
                {item.icon}
              </span>
              <span className="min-w-0">
                <span className="block text-xs font-semibold text-slate-100 group-hover:text-white truncate">
                  {item.title}
                </span>
                <span className="block text-[11px] text-slate-400 truncate">
                  {item.subtitle}
                </span>
              </span>
            </span>
            <svg
              viewBox="0 0 20 20"
              fill="currentColor"
              className="w-4 h-4 text-slate-500 group-hover:text-slate-200 shrink-0 transition-colors"
              aria-hidden="true"
            >
              <path
                fillRule="evenodd"
                d="M5.22 14.78a.75.75 0 0 0 1.06 0l7.22-7.22v5.69a.75.75 0 0 0 1.5 0v-7.5a.75.75 0 0 0-.75-.75h-7.5a.75.75 0 0 0 0 1.5h5.69l-7.22 7.22a.75.75 0 0 0 0 1.06Z"
                clipRule="evenodd"
              />
            </svg>
          </a>
        ))}
      </div>
    </div>

    <div className="flex items-center justify-center gap-4 pt-1 text-[11px] text-slate-400">
      <a
        href="https://www.npmjs.com/package/nostr-social-graph"
        target="_blank"
        rel="noopener noreferrer"
        className="hover:text-white transition-colors"
      >
        npm package
      </a>
      <span className="text-slate-600">·</span>
      <a
        href="https://mmalmi.github.io/nostr-social-graph/docs/"
        target="_blank"
        rel="noopener noreferrer"
        className="hover:text-white transition-colors"
      >
        API Docs
      </a>
    </div>
  </div>
);
