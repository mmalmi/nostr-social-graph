# NIP-XX

## Fact Events

`draft` `optional`

A fact event records one or more signed claims about one **subject**.
For example, Bea can sign “Alice controls this public key.” A UUID
identifies Alice. Bea can use the same UUID if Alice changes keys.

## What This Is For

Anyone can make or dispute claims about the same person, organization,
place or software release. The signature tells you which key made the
claim. Each reader decides which claims to trust.

## Kinds

- `7368`: fact operation
- `37368`: fact snapshot

## Subject And Content

Each event MUST have exactly one subject tag.

```json
["i", "<subject>", "subject"]
```

Subjects MUST be nonempty strings with at least one non-whitespace
character and no control characters. Compare them exactly, including case
and spaces. An entity SHOULD keep its subject when keys or attributes
change. Profiles MAY specify a format such as a UUID or release hash.

Operations and snapshots MUST have empty `content`. Profiles MAY define
encrypted extensions. Their public tags MUST still identify the subject
and extension `type`. Generic parsers MAY ignore them.

## Tags

The tag name states the relationship, called a predicate. The ordered
string values give its object and any qualifiers.

```json
["<predicate>", "<value-1>", "<value-2>", "..."]
```

Predicates MUST have at least two characters and no whitespace. Reserved
tags MUST NOT serve as predicates. Single letters are reserved for indexes
and links. Parsers SHOULD ignore unknown ones.

| Tag | Use |
| --- | --- |
| `i` | Subject if marked `subject`, otherwise a search index |
| `p` | Pubkey index |
| `e` | Event link |
| `d` | Snapshot address |
| `ms` | Snapshot time in milliseconds |

UUIDs and pubkeys SHOULD use canonical strings without `uuid:` or `p:`
prefixes. In Bea's event, `i` identifies Alice and `controls` names the
key Bea says Alice controls. The `p` tag helps relays find the claim.
Bea's key goes in the event's `pubkey` field (omitted here).

```json
{
  "kind": 7368,
  "content": "",
  "tags": [
    ["i", "6b7f5df4-1d2d-43a7-9b87-873e41a2d99a", "subject"],
    ["p", "4f355bdcb7c27f8f3e4f6c4ec8f996d45b33f2d9c93a9d5c7aa9a6e1a4e7f8aa"],
    ["controls", "4f355bdcb7c27f8f3e4f6c4ec8f996d45b33f2d9c93a9d5c7aa9a6e1a4e7f8aa"]
  ]
}
```

### Finding public facts

[NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md#tags)
relays are expected to index the first value of single-letter tags.
Use `{"kinds":[7368,37368],"#i":["<id>"]}` to find facts about an ID.
This also finds mentions. Check the `subject` marker locally.

Use `#p` for mentioned pubkeys, `#e` for links to an event and `#d` with
the author and kind for a snapshot. Fetch a known event by `ids`.
Check link markers, `type`, predicates and permissions locally. An index
can be missing or misleading. It proves nothing about the claim.

Add indexes only for public lookups the profile needs. For example, a
public key acceptance SHOULD index `key_pubkey` with `p`. Never use `p`
for `roster_op_id` or other event IDs, even though both look like keys.
Keep private facts and their indexes inside the encrypted payload.

## Operation Links

Kind `7368` operations MUST NOT use `d`. They MAY link to other operations.

```json
["e", "<event-id>", "", "prev"]
["e", "<event-id>", "", "replace"]
["e", "<event-id>", "", "dispute"]
```

- `prev` links the same author's earlier operation on this subject.
  A profile can allow authorized co-authors to share a history.
- `replace` names the operation the signer wants to supersede.
- `dispute` records an objection.

## Snapshots

A kind `37368` snapshot summarizes one subject's facts at an address.
It MUST include both tags with the same subject.

```json
["d", "<subject>"]
["i", "<subject>", "subject"]
```

Snapshots MAY link to the latest operations on each branch (heads).

```json
["e", "<event-id>", "", "head"]
```

Writers SHOULD sort and deduplicate tags before signing. Parsers MAY
treat `expiration` as metadata. Snapshots MAY include milliseconds.

```json
["ms", "<unix-ms>"]
```

If present, `ms` MUST be decimal Unix milliseconds and satisfy
`floor(ms / 1000) == created_at`.
For one address, clients SHOULD prefer the largest `created_at`, then
the largest `ms`, then event ID. This leaves relay replacement rules
unchanged. Readers still decide whether to trust the snapshot.

## Projection

Projection means working out the current state from signed events.
Use a profile's own rules when specified. [Groups](./fact-events.md?anchor=groups) MUST verify
signed history before deciding who has authority.

By default, clients SHOULD do the following.

1. Select the subject's operations. Sort by `created_at`, then event ID.
2. Remove operations targeted by accepted `replace` links. Apply the rest.
3. Record accepted disputes without removing the disputed facts.
4. Use `prev` links to find heads.

Signers can backdate events. Sorting gives clients a consistent order
but cannot prove which claim came first.
Clients decide which authors to accept and how to handle conflicts.

## Profiles

A profile defines the vocabulary, required fields and checks for one use.
Clients SHOULD ignore unfamiliar profiles and predicates.

### UUID Entity

Use a lowercase hyphenated UUID for an entity that can outlive a key
or exist outside Nostr. Suggested predicates include `name`, `controls`,
`same_as`, `member_of` and `not_member_of`.

### Review

Give each review its own subject. Crawlers MAY use a UUID or stable
source ID. Identify the reviewer and reviewed item by external ID, UUID
or a value defined by the profile.

| Suggested predicate | Value |
| --- | --- |
| `type` | `review` |
| `reviewer`, `review_of` | Reviewer and item IDs, respectively |
| `rating` | Score and maximum |
| `body`, `lang` | Text and language code, respectively |
| `published_at` | Unix time |
| `source`, `source_id` | Source name and review ID, respectively |

Crawlers SHOULD index the source review ID, URL, reviewer ID and item
ID with `i` tags.

### Haps Release Attestation

Use the exact signed release event ID in lowercase hex as the subject.
It binds the publisher, version, platform and content root. Never substitute
a package name or mutable version alias. Each signer publishes a kind
`37368` snapshot for that release.

```json
[
  ["d", "<release-event-id>"],
  ["i", "<release-event-id>", "subject"],
  ["type", "haps_release_attestation"],
  ["schema", "1"],
  ["approved", "true"],
  ["note", "Built from source; tests pass."],
  ["ms", "1720000000123"]
]
```

Each field has one scalar value. `approved` and optional `warning` accept
only `true` or `false`. Missing `warning` means `false`.

| `approved` | `warning` | Meaning |
| --- | --- | --- |
| true | false | Endorse |
| false | true | Warn |
| false | false | Withdraw |
| true | true | Invalid |

Use only the latest snapshot per signer and release. A note describes
what the signer claims. Ratings, identity claims and generic operations
cannot approve a release. A dispute cannot revoke someone else's snapshot.

Readers choose whom to trust. Haps counts only the reader and their
unmuted direct follows, including an explicitly configured starting point.
A publisher cannot endorse its own build but a followed publisher can
warn about it. A trusted warning blocks installs and updates unless the
user explicitly overrides it for that operation. Versions before 0.1.6
do not enforce warnings.

### Nostr Identity

The optional `nostr-identity` profile uses kind `7368` to manage a list
of keys and permissions called a **roster**. Anyone can sign a `controls`
claim without a roster. That claim grants no permissions. The `admin`
permission applies only within a roster.

Roster changes and acceptances MUST have empty `content`. Parsers MUST
reject anything else for those events. Link requests carry encrypted content.

#### Roster operations

Each operation records one change. `prev` can link to another authorized
signer's operation in the same profile. A snapshot alone cannot establish
who joined or left.

Require `type=nostr_identity_roster_op`, `schema=1`, `actor_pubkey` equal
to the signer, `client_nonce`, the event's `created_at` as decimal text
and one `op` below. `actor_seq` is an optional integer.

| `op` | Required facts | Optional facts |
| --- | --- | --- |
| `add_key` | `key_pubkey`, `key_added_at` | `key_subject`, `key_label`, any number of `key_purpose` and `key_capability` |
| `tombstone_key` | `target_pubkey` | `reason` |
| `set_key_capabilities` | `target_pubkey` | Any number of `capability` |
| `rotate_secret_epoch`, `repair_secret_wraps` | `secret_epoch` | Any number of `wrapped_secret` pairs `[pubkey, wrapped]` |

Only non-app keys MAY publish `key_label`. Apps can encrypt device labels
in the optional `encrypted_device_labels` fact.

| Wire name | `NostrIdentity` API |
| --- | --- |
| `app` | `app_key` |
| `recovery` | `recovery_phrase` |
| `remote_signer` | `nip46_signer` |
| `profile` | `social_profile` |
| `write` | `can_write_roots` |
| `admin` | `can_admin_profile` |
| `recover` | `can_recover_app_keys` |
| `receive_secret_wraps` | `can_receive_secret_wraps` |
| `decrypt_secret_epochs` | `can_decrypt_secret_epochs` |
| `add_key` | `add_facet` |
| `tombstone_key` | `tombstone_facet` |
| `set_key_capabilities` | `set_capabilities` |

The purpose `fips_transport` and the operations `rotate_secret_epoch`
and `repair_secret_wraps` keep their wire names.

#### Key acceptance

Require `type=nostr_identity_key_acceptance`, `schema=1`, `key_pubkey`,
one or more `purpose` values, `client_nonce` and `accepted_at`.
`key_pubkey` MUST equal the signer and `accepted_at` MUST equal the
event's `created_at`. The generic format allows an optional `roster_op_id`.

**Generic projection.** Verify IDs and signatures first. For each key,
clients MUST sort valid acceptances by `accepted_at`, then lowercase hex
event ID, both ascending. Use the last. A mismatched purpose or add ID
suppresses an older binding until another valid acceptance renews it.
Invalid signatures MUST NOT suppress valid acceptances.

**[Identity continuity](./identity-continuity.md).** A pin for continuity
v1 selects these rules. The event kind and schema alone cannot select
them. Clients MUST check acceptances and withdrawals against the exact
add. They MUST NOT select by date. Apply the draft's [history rules](./identity-continuity.md?anchor=roster-changes-and-snapshots),
including self-retirement by non-admins, repeated tombstones and
[merges](./identity-continuity.md?anchor=conflicting-histories).

#### FIPS transport identity

For a pinned continuity profile, verify the binding against the
[saved IDs](./identity-continuity.md?anchor=starting-with-one-nostr-key) and signed
roster history. A UUID alone cannot select a transport key. For other
profiles use the generic projection.

The active add approved by an admin and the transport key's signed
acceptance must both list only `fips_transport`.
The key must have zero capabilities. The acceptance's `roster_op_id`
must name that exact add. A tombstone ends the binding. Rejoining
requires a new add and matching acceptance.

This binding grants no app rights. Applications SHOULD use a transport
keypair distinct from profile and app keys.

#### Link requests

Use `type=nostr_identity_link_request`, the profile UUID as `i` subject and
the invite pubkey as `p`. Encrypt the JSON content from the joining key to
the invite key with NIP-44.

Include `identity`, `admin_pubkey`, `client_nonce` and optional `label`.
The three remaining fields are required. `invite_pubkey` MUST match
the public `p` tag, `joining_pubkey` MUST match the signer and
`requested_at` MUST equal `created_at`.

### Groups

Sharing with a group lets its admins choose future readers. The app
decides who can write, what to share and how much history readers see.

Groups can track membership alone or share a read key. In a keyed group,
each roster change starts a new **epoch**. Admins send the new key
privately to each member. Publishers then encrypt once for the group.

#### Signed roster

Each revision is a signed [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)
kind `7368` event with empty `content` and the full resulting roster.
A device change takes effect only through an authorized group revision.
A `member` tag shows that an admin listed the key. It says nothing about
the key holder's consent.

The first event (genesis) uses a fresh random 32-byte subject suffix.
Its **event ID** identifies the group. Anyone can copy a name or subject.
Recipients MUST verify and save this ID through a trusted invitation or
other authenticated channel. Invitations SHOULD also pin the latest known
revision so new devices can detect gaps.

Here Alice owns a keyed group with Bob. Angle brackets mark placeholders.

```json
[
  ["i", "group:<suffix>", "subject"],
  ["type", "group_roster_v1"],
  ["e", "<parent-id>", "", "replace"],
  ["member", "<alice>"],
  ["member", "<bob>"],
  ["admin", "<alice>"],
  ["owner", "<alice>"],
  ["epoch", "<sha256-of-epoch-key>"]
]
```

- Use 64 lowercase hex characters for IDs, suffixes, pubkeys and digests.
  Member keys MUST be valid x-only secp256k1 keys. Use integer Unix
  seconds from 0 through 2⁵³ − 1.
- Keep the tag order and field counts shown. Sort each block of `e`,
  `member` and `admin` tags in strictly increasing lexical order by its
  second field. Reject unknown, duplicate or noncanonical tags.
- There MUST be at least one admin. All admins MUST be members. The
  optional single `owner` MUST be an admin. Genesis has no parents.
  If present, the owner MUST sign it. Otherwise an admin MUST sign.
- Omit `epoch` for membership alone. Otherwise include it once, as
  SHA-256 of the raw 32-byte read key. Generate a fresh cryptographically
  random key for every revision, including merges. Never reuse keys.

#### Authority and conflicts

1. Start at the pinned genesis. Verify each event ID, signature and roster
   format. Ignore replays. Every later revision MUST have at least one parent.
   Fetch all ancestors privately and verify parents before children. Keep gaps
   pending.
2. The signer MUST be an admin in **every parent**. The subject, owner
   and presence of `epoch` MUST match every parent. Reject any epoch
   digest used by an ancestor.
3. A **head** is a verified revision with no verified child. Keep every
   branch, including late arrivals. Only one head can define membership.
   With several heads, pause access decisions, grants and publication,
   even if the digests match. Dates, arrival order, branch length and
   snapshots cannot settle a conflict.
4. Sign only against the heads reviewed. Recheck before granting access
   or publishing. An admin common to all heads can merge by signing a
   complete roster with all heads as parents.

In the [signed example](../fixtures/groups.json), one admin removes C
from A, B and C while another adds D. Applying `left` and `right` in either
order blocks grants. A union would restore C. The signed `merge` keeps A,
B and D. The Rust and TypeScript examples then decrypt at that head.
An admin demoted on either branch cannot sign the merge. A former admin
can still cause a conflict by signing from an older revision.

**Ownership is optional.** An ordinary admin can step down if another
remains. Without an owner, admins can remove the founder. An owner stays
an admin on every branch and can merge them while trusted. The owner
cannot resign or transfer ownership in place.

To change owners, replace a lost or stolen owner key or resolve a fork
with no trusted common admin, [start a new group](../ts/tests/groups.test.ts).
Anyone can do this. Review members, generate fresh keys and send new
invitations. Each recipient must independently verify the new genesis.
An invitation from the old group or an old admin alone is insufficient.
Resource owners must approve the new audience. The old group may still exist.

#### Private delivery

Clients MUST keep private rosters and keys off public feeds. For private
delivery, a current admin can use one [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md)
gift wrap per recipient with [NIP-44 v2](https://github.com/nostr-protocol/nips/blob/master/44.md).
Send only the outer wrap to relays.

1. The signed kind `1059` wrap has only `["p","<recipient>"]`.
   The signed kind `13` seal inside has no tags.
2. The seal contains an unsigned kind `7368` rumor with its computed ID.
   Its author MUST equal the seal signer. The only tags, in order, are
   `["i","<genesis-id>","subject"]`, `["type","group_delivery_v1"]` and
   `["p","<recipient>"]`. Never process this rumor as a fact.
3. Rumor `content` is a JSON string encoding an object with `event`
   (the signed roster) and `key` (the raw epoch key in 64 lowercase hex
   characters or JSON `null`). The sender can differ from the roster
   signer. Send missing ancestors with `null`. Never send past keys.
4. Senders MUST limit the serialized rumor including ID to 40,000 UTF-8
   bytes. Reject wrap or seal content over 100,000 bytes each. Use another
   authenticated private transport for larger rosters. Never truncate.

Verify both envelopes, local recipient, rumor ID and tags, then verify
the roster independently. Release the key only if the pin matches, the
revision is the sole current head, its admin sent it to a current member
and the key hashes to its epoch. An old grant MUST NOT roll back state.

Hold authenticated deliveries with missing parents in bounded private
storage. Fetch missing history and repeat all checks. Discard superseded
keys. Request redelivery after eviction.

#### Encrypted resources

Use AES-256-GCM with the epoch key, a fresh random 12-byte nonce per
encryption and a 16-byte tag. Send `nonce || ciphertext || tag`. Use
this compact UTF-8 JSON array as additional authenticated data with
NIP-01 event ID string escaping.

```json
["nostr-groups/v1","<genesis-id>","<head-id>","<resource>"]
```

The `resource` string MUST identify the app, publisher and object. It MUST
be nonempty and use only ASCII bytes `0x21` through `0x7e`. Verify context and tag
before using plaintext. Any reader can encrypt, so check the publisher's
signature and write rights separately. Rotate well before 2³² encryptions
per key across all writers and resources combined.

#### Synchronization and privacy

Persist the pin, verified history and heads. Restore them before granting
access. New devices need an authenticated pin and verified history.
Listen for updates and retry missing deliveries privately. Relays can
hide removals. Silence cannot confirm membership. Pause sensitive
writes on gaps or conflicts.

New members can see past rosters. External signers may see plaintext.
Relays see recipients, sizes and timing. Removed members retain old keys
and data. Use fresh keys for future content. Rewrapping an old key cannot
revoke it. Offline writers may still expose data before learning of a
removal.
