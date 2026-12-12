import { SocialGraph, chooseTrustedAuthors, type TrustedAuthorSelection } from 'nostr-social-graph';
import { createRankingSnapshot, buildGraphUsers } from 'nostr-social-graph/ranking';
import { Group, genesisDraft, EpochKey } from 'nostr-social-graph/groups';

declare const selection: TrustedAuthorSelection;
const graph = new SocialGraph(selection.rootPubkey);
const authors = chooseTrustedAuthors(selection);
createRankingSnapshot(graph);
buildGraphUsers(graph, { mode: 'ppr' });

// @ts-expect-error The constructor must retain its type when declaration checks are skipped.
const invalidConstructor: symbol = SocialGraph;
// @ts-expect-error Trusted authors are public keys.
authors.add(42);

declare const group: Group;
const epoch = new EpochKey();
genesisDraft(group.current, 0, epoch.id);
// @ts-expect-error The signed member list is immutable.
group.current.members.push('untrusted');
