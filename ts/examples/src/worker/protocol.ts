import type {
  CompactGraphSize,
  ListChangeAction,
  ListEventDiff,
  NostrListEvent,
  SpotlightConnectionItem,
  SpotlightConnectionsResult,
  VisualGraphBuilderMode,
  VisualSubgraphData,
  VisualSubgraphOptions,
  VisualSubgraphProgress,
} from "./compactGraph";
import type { ProfileEntry, SearchHit } from "./profileIndex";

export type DatasetTier = "expanded" | "full" | "mobile" | "custom";

export interface GraphStatusSnapshot {
  ready: boolean;
  loading: boolean;
  progressStage: string;
  progressLoaded: number;
  progressTotal: number;
  error: string | null;
  datasetTier: DatasetTier;
  datasetLabel: string;
  datasetBytes: number;
  graphCompletedAt: number | null;
  profileCount: number;
  profilesSource: string;
  fullSnapshotBytes: number;
  fullProfileDataBytes: number;
  root: string;
  decodeMs: number;
  bfsMs: number;
  stats: CompactGraphSize;
  version: number;
  layoutVersion: number;
}

export interface ProfileSummary {
  pubKey: string;
  distance: number;
  followingCount: number;
  followerCount: number;
  mutedCount: number;
  mutedByCount: number;
  isFollowingRoot: boolean;
  isFollowedByRoot: boolean;
  isMutedByRoot: boolean;
  isOvermuted: boolean;
  followedByFriendsCount: number;
  followedByFriends: ProfileEntry[];
  mutedByFriendsCount: number;
  mutedByFriends: ProfileEntry[];
  profile: ProfileEntry;
}

export type RelationKind = "following" | "followers" | "muted" | "mutedBy";

export interface RelationUserItem extends ProfileEntry {
  distance: number;
  followerCount: number;
  followedByFriendsCount: number;
}

export interface RelationsPage {
  items: RelationUserItem[];
  total: number;
  hasMore: boolean;
}

export type TopProfileRanking = "followed" | "muted";

export interface TopProfileItem extends ProfileEntry {
  count: number;
  distance: number;
}

export interface ExploreBucket {
  distance: number;
  andAbove?: boolean;
  count: number;
  samples: (ProfileEntry & { followerCount: number; distance: number })[];
}

export interface VisualGraphPayload extends VisualSubgraphData {
  names: string[];
  nip05s: string[];
  pictures: (string | undefined)[];
  profileChecked?: Uint8Array;
  pubKeyToIndex?: ReadonlyMap<string, number>;
}

export interface InitConfig {
  root: string;
  expandedUrl: string;
  mobileUrl: string;
  profileDataUrl: string;
  hashtreeIndexRef: string | null;
  blossomServersRaw: string | null;
  includeOvermuted?: boolean;
}

export interface ResolvedListEventDiff extends ListEventDiff {
  targetProfile?: ProfileEntry;
  targetDistance?: number;
  targetMutual?: number;
}

export interface ApplyEventsDiffResult {
  changed: boolean;
  diffs: ResolvedListEventDiff[];
}

export type WorkerRequest =
  | { id: number; type: "init"; config: InitConfig }
  | { id: number; type: "setRoot"; root: string }
  | { id: number; type: "setIncludeOvermuted"; includeOvermuted: boolean }
  | { id: number; type: "getProfileSummary"; pubKey: string }
  | {
      id: number;
      type: "getRelationsPage";
      pubKey: string;
      relation: RelationKind;
      offset: number;
      limit: number;
      shuffleSeed?: number;
    }
  | {
      id: number;
      type: "getDistanceUsersPage";
      distance: number;
      andAbove?: boolean;
      offset: number;
      limit: number;
      shuffleSeed?: number;
    }
  | { id: number; type: "getExploreSummary"; sampleCount: number; reshuffle?: boolean }
  | { id: number; type: "search"; query: string; limit: number }
  | { id: number; type: "extractVisualSubgraph"; options: VisualSubgraphOptions }
  | { id: number; type: "loadFullSnapshot"; includeProfiles: boolean }
  | { id: number; type: "loadFullProfiles" }
  | { id: number; type: "loadPreset"; tier: "expanded" | "mobile" }
  | { id: number; type: "loadBinary"; buffer: ArrayBuffer; merge: boolean; label: string }
  | { id: number; type: "exportBinary" }
  | { id: number; type: "applyEvents"; events: NostrListEvent[]; refreshLayout?: boolean }
  | { id: number; type: "applyEventsWithDiffs"; events: NostrListEvent[]; refreshLayout?: boolean }
  | { id: number; type: "upsertProfile"; profile: ProfileEntry }
  | { id: number; type: "markProfilesChecked"; pubKeys: string[] }
  | { id: number; type: "getTopProfiles"; ranking: TopProfileRanking; limit: number }
  | { id: number; type: "getFollowingPubKeys"; pubKey: string }
  | { id: number; type: "getSpotlightConnections"; pubKey: string; maxTotal?: number }
  | { id: number; type: "filterSocialGraphPubKeys"; pubKeys: string[]; maxDistance?: number }
  | { id: number; type: "recalculateDistances" }
  | { id: number; type: "clearCache" }
  | { id: number; type: "cancelDownload" };

export type WorkerResponse =
  | { type: "status"; status: GraphStatusSnapshot }
  | { type: "progress"; id: number; stage: string; progress: number }
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

export type {
  CompactGraphSize,
  ListChangeAction,
  ListEventDiff,
  NostrListEvent,
  ProfileEntry,
  SearchHit,
  SpotlightConnectionItem,
  SpotlightConnectionsResult,
  VisualGraphBuilderMode,
  VisualSubgraphOptions,
  VisualSubgraphProgress,
};
