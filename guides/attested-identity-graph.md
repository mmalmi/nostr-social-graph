# Keeping an attested identity graph in memory

*Proposed library design for [identity continuity](../nips/identity-continuity.md).
The query names below illustrate behavior. They are not shipped APIs.*

Bea follows Alice's npub. Alice pairs a laptop, retires her phone and
changes her name. What should Bea see?

- **Follow key** keeps the original Nostr subscription. No other key
  inherits it. This is the default for existing follows.
- **Follow profile** saves the verified profile reference privately. Bea
  keeps following that profile across authorized rotations. She can keep
  her own name for Alice and see who vouched for the new one.
- **Remember person** keeps Bea's private contact across profiles. After
  total key loss she can recognize Alice again without giving a stranger
  Alice's follows, reputation or file access.

These choices can coexist. Show which one is in use, including the actual
signer of a post. Never publish a profile follow as a list of device keys.

## Three stores with different lifetimes

1. Keep the existing web of trust (WoT) keyed by public keys. A key-only
   client needs no identity store, new subscription, migration or change
   to graph snapshots. Preserve existing non-key nodes too. A change to a
   public key follow requires the follower's own signed list update. A new
   key starts without the old key's network reach.
2. On demand, index signed evidence by **profile reference** (16-byte UUID
   and 32-byte founding event ID). Anyone with the same evidence can
   compute the same roster and statement states. Share a cache only for
   public evidence. Keep private evidence in the recipient's storage.
3. Per viewing account, keep profile follows, mutes, trusted witnesses by
   attribute, checked enrollments, local holds and accepted associations
   with a private contact. This is where [contact memory](./private-contact-memory.md)
   belongs. Switching accounts replaces this view and all private data.
   Never include it or private evidence in WoT exports, public snapshots,
   diagnostics or discovery tags. Even a lookup by public UUID can tell
   the relay which profiles the viewer tracks.

Join by full pubkey at read time. Never insert a key into the WoT
just to look it up. The [Rust node table](../rust/crates/nostr-social-graph/src/storage.rs)
and [TypeScript IDs](../ts/src/UniqueIds.ts) use local integer handles.
Those can change on load or [reprojection](../ts/src/projectSocialGraph.ts).
Never store a WoT handle as an identity.

A UUID-only database can assign a random local contact ID and keep a
private mapping from the full key or profile pair. Sync the mapping
privately if needed. A database ID cannot authenticate a public profile.

## What to keep hot

Start with three maps. Store the signed bytes and full proof history
separately for replay.

| Lookup | Result |
| --- | --- |
| Founding event ID | Verified UUID, generation, heads, conflicts, removals and enrollments by add ID |
| Pubkey | List of accepted enrollments with profile reference, add ID and status |
| Founding event ID and attribute | Claims by assertion ID with typed values, signer, issuer proof, disputes and withdrawals |

Verify the UUID against the signed founding event on every imported
reference. An attacker can copy the UUID and backdate a new founding event.
Keep causal parents separate from approval edges. Retain the approving
add, purpose, capabilities and acceptance IDs for each enrollment.
Only index a key for discovery once it signed the matching acceptance
or self-founded the profile. A mention, invitation or unilateral add
is insufficient. Keep past links for warnings. One key can accept links
to several profiles. Never collapse them or infer links transitively.

The [sizing experiment](../scripts/measure-identity-index.mjs) used about
11 MiB of additional JavaScript heap for 2,000 profiles, 10,000 device
keys and 20,000 name assertions on Node 26.13.1. Run
`node --expose-gc scripts/measure-identity-index.mjs` in a fresh process.
It measures synthetic rows in three maps after garbage collection. It
excludes proofs, forks, withdrawals, pending events, private state and
the WoT. Measure those separately before setting a cache budget. Consider
interned IDs and packed arrays if larger workloads justify them.

## Ingestion and invalidation

- Start with pinned profiles and explicitly requested candidates. Bound
  discovery depth, outstanding fetches, pending bytes, fan-out and work
  per source. Avoid subscribing to every kind 7368 event.
- Verify signatures and raw tags before indexing. Deduplicate valid events
  by ID. Resolve missing parents, issuer proofs and targets asynchronously.
  Keep a withdrawal that arrives before its assertion. A timeout is
  incomplete evidence. Never treat a truncated reverse lookup as unique.
- When a late branch, removal or withdrawal arrives, mark affected answers
  pending and advance the affected profile's generation. Rebuild that
  profile and its key index together. On read, check the generations
  of both subject and issuer and the current viewer settings. Recompute
  stale results before returning them. A cached claim must never let a
  revoked device keep vouching. Claims cannot change rosters.
- Evict cold rows to durable storage. Preserve pinned heads, evidence of
  removals and withdrawals, conflicts and private checkpoints across
  restarts. On a gap or budget overrun return incomplete and reload before
  use. A cache miss cannot make an old assertion or key active again.
- Changing a nickname, witness preference or WoT root invalidates only
  the corresponding viewer results. It cannot change signed history.

## Queries and limits on trust

`profilesForKey(k)` returns candidates with purpose and exact add ID. A
single verified bilateral social link may suggest a profile for review.
On unlink, ambiguity or incomplete evidence, drop that suggestion. A
pinned profile never follows a redirect through its former social key.
Warn about previous links, mutes or reports when reviewing a change.
Keep those signals attached to the keys they actually describe.

`resolve(profile, use)` starts at the pinned history. Filter for the
requested use, current eligibility and local holds. A profile follow can
show verified profile statements from a successor with `attest`. An
ordinary note signed only by a pubkey remains a key-authored note. Show
it as such even when displaying a related profile. A storage, recovery
or discovery key has no implicit permission to speak for a profile.
A profile mute filters that profile across rotations. A key mute still
filters that key, including inside profile results.

`claimsFor(profile, attribute)` returns values, supporting and disputing
statement IDs, signer, basis for attribution and status. Show a private
label first, followed by trusted testimony, self-descriptions and history.
Keep conflicting claims visible. Count at most one independent voice per
recognized person for a value. Deduplicate devices, repeated statements
and overlapping signer identities. Unknown sources add no trust.

Never write these answers back as follow edges, alias merges, PageRank
seeds, [trusted authors](../ts/src/trustedAuthors.ts) or group grants.
Aggregate witnesses before computing reputation. A service that gives a
profile a storage allowance also charges all its devices to that one budget.
After total loss, an introduction opens a review. The old profile remains
in history. Following or sharing with the replacement is a fresh choice.
