# NIP-XX

## Fact Events

`draft` `optional`

Fact events are tag-native subject-predicate-object statements. They let Nostr
apps publish signed facts about one subject identifier, update or dispute facts,
and materialize trusted views without creating a new event kind for every app
data model.

## What This Is For

Apps often need to say:

- this subject is the same entity as `github:alice`
- this pubkey controls this entity
- this app key was revoked and replaced
- this review is about this place
- this key belongs to this profile roster

This is the same shape used by knowledge graphs and RDF, but expressed as Nostr
events. The event subject is the subject, each multi-character tag name is a
predicate, and the tag values are the object or object arguments. This NIP does
not require RDF syntax, RDF stores, global ontologies, or a reasoning engine.

Persistent non-key subjects matter because identities should not always be tied
to one Nostr key. A person, app profile, organization, business, map location,
review, or imported Web account can keep the same subject while keys, names,
labels, metadata, or current facts change. This also represents entities that
are not on Nostr.

For Nostr identities, this supports per-app or per-device keys instead of one
shared long-lived private key. Users can revoke a compromised key, rotate to a
new key, and keep the same identity subject.

This NIP defines only the reusable envelope: one subject identifier, tag-native
facts, append-only operations, optional snapshots, operation links, and local
trust decisions. It does not define global truth, uniqueness, or a universal
predicate registry.

## Kinds

- `7368`: fact operation
- `37368`: fact snapshot

## Subject And Content

Each fact event MUST have exactly one subject tag:

```json
["i", "<subject>", "subject"]
```

The subject MUST be a non-empty identifier string. For a given profile or
publisher, the same logical entity SHOULD keep the same subject when keys,
names, labels, metadata, or current facts change. Profiles MAY require a
specific subject format, such as canonical lowercase hyphenated UUIDs. Generic
helpers treat subjects as opaque, case-sensitive identifiers, without trimming
or case folding. Subjects MUST NOT consist only of whitespace or contain control
characters. Release event hashes can be subjects directly; they need no UUID.

The event `pubkey` is the claim author, not the subject.

Generic fact operations and snapshots MUST have empty `content`. Profiles MAY
define extension events with non-empty encrypted `content`, but they MUST still
expose enough public tags to identify the subject and extension `type`. Generic
fact parsers MAY ignore such extensions.

## Tags

Single-character tags are reserved for indexing and references:

- `i`: subject and other searchable identifiers
- `p`: pubkeys
- `e`: event links
- `d`: snapshot address

`ms` is reserved for snapshot millisecond metadata.

Reserved tags are not facts. Unknown single-character tags SHOULD be ignored by
fact parsers. `d`, `e`, `i`, `ms`, and `p` MUST NOT be used as fact predicates.

`i` tags without the `subject` marker are index-only. They make the event easier
to find, but do not assert a fact.

Fact tags use a multi-character predicate as the tag name:

```json
["<predicate>", "<value-1>", "<value-2>", "..."]
```

Predicates MUST be at least two characters and MUST NOT contain whitespace. Tag
values are ordered strings. For simple binary facts, the first value is the
object; additional values qualify the fact.

UUID and pubkey values SHOULD be bare canonical strings, without `uuid:` or `p:`
prefixes, when a profile uses those value types.

Example:

```json
{
  "kind": 7368,
  "content": "",
  "tags": [
    ["i", "6b7f5df4-1d2d-43a7-9b87-873e41a2d99a", "subject"],
    ["i", "github:alice"],
    ["p", "4f355bdcb7c27f8f3e4f6c4ec8f996d45b33f2d9c93a9d5c7aa9a6e1a4e7f8aa"],
    ["same_as", "github:alice"],
    ["controls", "4f355bdcb7c27f8f3e4f6c4ec8f996d45b33f2d9c93a9d5c7aa9a6e1a4e7f8aa"],
    ["rating", "4", "5"]
  ]
}
```

In this example, `same_as`, `controls`, and `rating` are facts. The non-subject
`i` and `p` tags are searchable indexes.

## Operation Links

Kind `7368` events MAY link other fact operations:

```json
["e", "<event-id>", "", "prev"]
["e", "<event-id>", "", "replace"]
["e", "<event-id>", "", "dispute"]
```

- `prev`: previous operation by the same author for the same subject, unless
  a profile defines shared history with authorized co-authors
- `replace`: operation this author intends to supersede
- `dispute`: operation this author disputes

Kind `7368` operation events MUST NOT use a `d` tag.

## Snapshots

Kind `37368` events are addressable snapshots of a subject's materialized facts.
They MUST include:

```json
["d", "<subject>"]
["i", "<subject>", "subject"]
```

The `d` tag MUST equal the subject. Snapshot events MAY link operation heads:

```json
["e", "<event-id>", "", "head"]
```

Snapshot tags SHOULD be deduplicated and sorted before signing. Snapshot parsers
MAY ignore `expiration` as snapshot metadata rather than a fact predicate.

Snapshots MAY include millisecond metadata:

```json
["ms", "<unix-ms>"]
```

If present, `ms` MUST be a decimal Unix timestamp in milliseconds and
`floor(ms / 1000)` MUST equal event `created_at`. When multiple snapshots for
the same address are available, consumers SHOULD prefer the snapshot with the
larger `created_at`, then larger `ms`, then event id. The `ms` tag helps
clients order snapshots created in the same second; it does not change relay
replacement rules by itself.

Snapshots are conveniences, not universal truth. Consumers still decide whether
to trust the snapshot author and facts.

## Projection

Profiles can specify their own projection rules. For [Groups](#groups), clients
MUST validate signed ancestry before deciding who has authority. Sorting by
time or accepting a snapshot cannot establish group membership.

For the default projection, consumers SHOULD follow these steps.

1. Keep only operations for the target subject.
2. Sort operations by `created_at`, then event id.
3. Remove operations referenced by accepted `replace` links.
4. Apply the remaining facts.
5. Record accepted `dispute` links as metadata; disputes do not remove facts.
6. Use `prev` links to compute operation heads.

Conflict resolution is local policy. Clients may accept only selected authors,
prefer recent operations, or show disputed facts with warnings.

## Profiles

The base format intentionally reserves few predicates. A profile can define
application vocabulary, required `type` facts, validation rules, and mappings to
app data. Consumers SHOULD ignore predicates and profiles they do not
understand.

### UUID Entity

Uses a canonical lowercase hyphenated UUID subject for a durable entity that may
outlive keys or represent a non-Nostr entity.

Suggested predicates: `name`, `controls`, `same_as`, `member_of`,
`not_member_of`.

### Review

Treats each review as its own subject. Crawlers MAY use UUID subjects or persistent
source-scoped identifiers. The reviewer and reviewed object can be external
identifiers, UUID subjects, or profile-defined values.

Suggested predicates:

- `type`: `review`
- `reviewer`: reviewer identifier or UUID
- `review_of`: reviewed identifier or UUID
- `rating`: value and maximum
- `body`: review text
- `lang`: language code
- `published_at`: unix timestamp
- `source`: source name
- `source_id`: source review id

Crawlers SHOULD add `i` tags for source review id, source URL, reviewer id, and
reviewed object id.

### Haps Release Attestation

Uses the canonical lowercase hex event ID of an exact signed software release as
its subject. The release event commits to its publisher, version, platform, and
content root. No UUID mapping is needed.

Kind `37368` snapshots express one signer's current claim about that release:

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

Each profile field is a single scalar. `approved` is exactly `true` or `false`;
the optional `warning` field is also exactly `true` or `false` and defaults to
`false` when absent. Both fields cannot be true. `approved=true` endorses the
release; `approved=false, warning=true` warns about it; both false withdraw the
signer's claim without endorsing or warning. The note describes the signer's claim, not
proof the work happened. A release hash must not be replaced by a package name or
mutable version alias. Different versions or platforms have separate subjects.

Consumers select the latest snapshot per signer and subject and apply their own
trust policy. Duplicate snapshots do not create extra votes. Claims about an
identity, product ratings, and generic fact operations are not release approval.
Operation-level disputes remain separate claims and cannot revoke another
signer's snapshot.

Haps counts endorsements and warnings only from the reader and their unmuted
direct follows (including an explicitly configured starting point). Publisher
self-endorsements do not count, but a followed publisher can warn about its own
build. An active trusted warning blocks installation and updates unless the user
explicitly overrides warnings for that operation. Unknown or distant signers do
not affect that policy. Haps versions before 0.1.6 do not enforce warnings.

### Nostr Identity

The `nostr-identity` implementation defines profile identity events on top of
fact operations. Generic fact-event consumers do not need to implement this
profile.

The [identity continuity draft](./identity-continuity.md) describes how
devices can sign each other's enrollments and how people can vouch for
attributes across key changes. It specifies additional verification rules.
For roster operations, `prev` can reference other authorized signers'
operations in the same profile history.

Identity operations record individual changes. The
[continuity rules](./identity-continuity.md#roster-changes-and-snapshots)
retain each approver's signature and link changes to the reviewed heads.
A kind `37368` snapshot alone cannot establish enrollment or removal.
Clients opting into that profile MUST also apply its rules for exact-add
acceptance, non-admin self-retirement, repeated tombstones and
[merging roster changes](./identity-continuity.md#conflicting-histories).
Keep these rules separate from the generic projection below.

Roster operations and facet acceptance events use kind `7368` and MUST have
empty `content`; parsers MUST reject non-empty `content`. Link requests use kind
`7368` with encrypted `content`.

Roster operations have:

- `type`: `nostr_identity_roster_op`
- `schema`: `1`
- `actor_pubkey`: signer pubkey
- `actor_seq`: optional integer
- `client_nonce`: caller nonce
- `created_at`: event timestamp as decimal text
- `op`: `add_key`, `tombstone_key`, `set_key_capabilities`,
  `rotate_secret_epoch`, or `repair_secret_wraps`

Operation-specific facts:

- `add_key`: `key_pubkey`, optional `key_subject`, zero or more `key_purpose`,
  zero or more `key_capability`, `key_added_at`, optional `key_label`
- `tombstone_key`: `target_pubkey`, optional `reason`
- `set_key_capabilities`: `target_pubkey`, zero or more `capability`
- `rotate_secret_epoch` / `repair_secret_wraps`: `secret_epoch`, zero or more
  `wrapped_secret` facts with `[pubkey, wrapped]`

Neutral capabilities are `admin`, `write`, `recover`, `receive_secret_wraps`,
and `decrypt_secret_epochs`. Neutral purposes are `app`, `recovery`,
`remote_signer`, `profile`, and `fips_transport`.

The app-facing `NostrIdentity` API maps:

- purposes to `app_key`, `recovery_phrase`, `nip46_signer`, `social_profile`,
  and `fips_transport`
- capabilities to `can_write_roots`, `can_admin_profile`,
  `can_recover_app_keys`, `can_receive_secret_wraps`,
  `can_decrypt_secret_epochs`
- ops to `add_facet`, `tombstone_facet`, `set_capabilities`,
  `rotate_secret_epoch`, `repair_secret_wraps`

App-key labels are not published as `key_label` facts. Device labels are carried
only by the optional `encrypted_device_labels` extension fact, whose payload is
app-encrypted. Non-app facets such as `social_profile` MAY publish `key_label`.

Facet self-acceptance events have:

- `type`: `nostr_identity_key_acceptance`
- `schema`: `1`
- `key_pubkey`: accepting facet pubkey, which MUST equal the event signer
- one or more `purpose`
- optional `roster_op_id`
- `client_nonce`
- `accepted_at`, which MUST equal event `created_at`

Only events with valid event IDs and signatures participate in acceptance
projection. For the generic projection, consumers MUST order each key's
valid acceptances by `accepted_at`, then by lowercase hexadecimal event ID,
both ascending. The last event in that order is the projected acceptance.
A later acceptance whose purposes or `roster_op_id` do not satisfy a binding
suppresses an older valid binding until a still-later valid acceptance
renews it. An invalidly signed event MUST NOT suppress a valid acceptance.

The optional continuity profile instead checks each exact enrollment
against all matching acceptances and withdrawals. It MUST NOT use the
latest acceptance per pubkey for that check. Existing transport bindings
continue to use the generic projection.

#### FIPS transport identity

The `fips_transport` purpose binds a profile identity to a FIPS process or
device transport key without granting that key application authority. A
consumer resolves an active binding only when all of these conditions hold:

- the projected roster contains an admin-authorized `add_key` for the transport
  pubkey with `fips_transport` as its only purpose and zero capabilities;
- the transport key signed a key-acceptance event containing
  `fips_transport` as its only purpose; and
- that acceptance's `roster_op_id` names the exact `add_key` operation that is
  still active in the projected roster.

A `tombstone_key` invalidates the binding. Re-adding the same transport pubkey
requires a new self-acceptance linked to the new `add_key`. Any projected
capability or additional purpose makes the key ineligible as a transport-only
binding.

Applications SHOULD generate a transport keypair distinct from profile and app
keys. These rules reuse the kind-7368 roster and acceptance projections; they
do not define another event kind or application authorization path.

Link requests are encrypted extension events with:

- `type`: `nostr_identity_link_request`
- subject `i` tag: profile UUID
- `p` tag: invite pubkey
- `content`: NIP-44 ciphertext encrypted from the joining key to the invite key

The encrypted JSON contains `identity`, `admin_pubkey`, `invite_pubkey`,
`joining_pubkey`, `client_nonce`, `requested_at`, and optional `label`.
`requested_at` MUST equal event `created_at`; `joining_pubkey` MUST equal the
event signer; `invite_pubkey` MUST match the public `p` tag.

### Groups

A group is a set of member keys managed by one or more admins. A resource
owner can grant the group access to a folder, repository or feed. Granting
access to a changing group delegates future reader selection to its admins.
The application decides who can write, which resources are shared, and how
much history a new reader can see.

A group can track membership alone or distribute a shared read key. In the
second case, each roster revision starts a new **epoch**. Admins send the new
key privately to each current member. A publisher can then encrypt once for
the whole group until the next revision.

#### Signed roster

Each revision is a signed [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md)
kind `7368` operation with empty `content` and the complete resulting roster.
For keyed groups this binds the exact membership to its epoch. Apply device
changes from a linked identity through an authorized group revision. A
device change alone cannot alter the group's signed membership.

The founding event (genesis) uses a fresh random 32-byte subject suffix.
The group ID is the **genesis event ID**. A recipient MUST authenticate and
pin this ID through a trusted invitation or other authenticated channel.
The invitation SHOULD also pin the latest known head so a new device can
detect an incomplete history. Anyone can copy a subject or display name
into a different genesis.

The following tag sequence shows a keyed revision with one parent, two
members, one admin and a permanent owner. Angle brackets denote placeholders.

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

- IDs, suffixes, public keys and digests use 64 lowercase hex characters.
  Member keys MUST be valid x-only secp256k1 public keys. Timestamps in this
  profile are integer Unix seconds in the range 0 through 2⁵³ − 1.
- Preserve the tag order and arity above. Repeat `e`, `member` and `admin`
  within their respective blocks in strictly increasing lexical order of
  their second fields. Reject unknown, duplicate or noncanonical tags.
- There MUST be at least one admin. Every admin MUST be a member. The optional
  single `owner` MUST be an admin. Genesis has no parents and MUST be signed
  by an admin, specifically the owner if present. With no owner, admins can
  remove the founder.
- The optional single `epoch` is SHA-256 of the raw 32-byte read key. Use a
  fresh cryptographically random key for every keyed revision, including a
  merge. Never reuse keys between groups. Omit the tag for membership alone.

#### Authority and conflicts

1. Verify the event ID, signature and roster format before use. Start from the
   pinned genesis. Replaying a verified event ID has no effect.
2. Every later revision MUST have at least one parent. Obtain and validate all
   parents privately, in ancestry order, back to that genesis. Keep incomplete
   updates pending. A child's subject, optional owner and presence or absence
   of an epoch MUST match every parent. Its signer MUST be an admin in
   **every parent**. Reject any epoch digest repeated from an ancestor.
3. A head is a verified revision with no verified child. Keep all branches,
   including a late child of an older revision. Siblings with the same digest
   still conflict. Only a single head defines current membership. Never break
   ties by timestamp, branch length, arrival order or a kind `37368` snapshot.
4. Sign updates against exactly the heads the admin reviewed. Recheck before
   sending grants or publishing. During a conflict, pause current access
   decisions, grants and publication. An admin common to all heads can sign a
   complete reconciled roster naming all heads as parents. If no such admin
   remains, establish a new group and obtain fresh approval for its ID.

The [signed example](../fixtures/groups.json) starts with A, B and C. One
admin removes C while another adds D. Each signs a complete list against
the same parent. Keep both revisions in either arrival order. Comparing
each with the common parent reveals both edits. The signed merge names
both parents and keeps A, B and D. Taking the union would restore C.
Taking either revision alone would lose an edit.

If one branch removes Bob as admin and another adds Carol, Bob
cannot sign the merge. A common admin must explicitly decide whether Carol
belongs in the resulting roster. Even a former admin can cause a conflict
by signing from a point at which they were authorized.

An owner is optional even for keyed groups. An owner stays an admin in
every revision, which gives branches a common merge signer as long as
that key is usable and trusted. An ordinary admin can step down if another
admin remains. An owner cannot resign or transfer that role in place.
Without an owner, a remaining admin can remove a lost founder like any
other admin.

Anyone can start a new group. This is the way to change owners, replace
a lost or stolen owner key or move on when admins cannot resolve a fork.
Review the members, generate fresh keys and send fresh invitations. Each
recipient must independently confirm the new genesis. A resource owner
must separately approve the new audience. Copying the old name or roster
transfers no authority. The old group can continue to exist. See the
[signed group tests](../ts/tests/groups.test.ts).

#### Private delivery

For a private group, clients MUST keep signed rosters and keys off public
feeds. The optional delivery format uses one
[NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md) gift wrap
per recipient, with [NIP-44 v2](https://github.com/nostr-protocol/nips/blob/master/44.md)
encryption. A current admin sends to a current member. Only the outer wrap
goes to relays.

- The signed kind `1059` wrap has exactly one tag `["p","<recipient>"]`.
  Inside it, the signed kind `13` seal has no tags.
- Inside the seal, the unsigned kind `7368` rumor includes its computed ID.
  Its author MUST equal the seal signer. Its exact tags in order are
  `["i","<genesis-id>","subject"]`, `["type","group_delivery_v1"]` and
  `["p","<recipient>"]`. This transport rumor is never projected as a fact.
- The rumor's `content` is a JSON string encoding an object with `event`
  (the complete signed roster event) and `key` (64 lowercase hex characters
  encoding the raw epoch key, or JSON `null`). The sender may differ from
  the roster signer. Send missing ancestors with `null`, never past keys.
- Senders MUST limit the serialized rumor including its ID to 40,000 UTF-8
  bytes. Reject wrap or seal content exceeding 100,000 bytes each. If a
  roster is too large, use another authenticated private transport. Never
  truncate membership.

Verify both signed envelopes, the local recipient, the rumor ID and tags,
and the enclosed event independently. Apply the roster rules above even
for authenticated deliveries. Release a key only if the pinned ID matches,
the enclosed event is the unique current head, the sender is its admin, the
recipient is its member and the key hashes to its epoch. A valid grant for
an older head MUST NOT roll back current state.
If ancestry is missing, retain the authenticated delivery privately as
pending within bounded storage. Fetch the missing revisions, then repeat
all release checks against the current heads. Discard superseded keys.
Request redelivery if a pending item was evicted.

#### Encrypted resources

For a keyed group, encrypt bytes using AES-256-GCM under the epoch key.
Use an independent random 12-byte nonce per encryption and a 16-byte tag.
The wire bytes are `nonce || ciphertext || tag`. Additional authenticated
data is the UTF-8 encoding of this compact JSON array, serialized using
the same string escaping as a NIP-01 event ID preimage.

```json
["nostr-groups/v1","<genesis-id>","<head-id>","<resource>"]
```

The application MUST define a nonempty resource string of ASCII bytes
`0x21` through `0x7e` that binds the application, publisher and object.
Verify the expected context and authentication tag before using plaintext.
Rotate well before 2³² encryptions **in aggregate across all writers and
resources** under a key. Any reader can generate valid ciphertext. Verify
the publisher's signature and write authorization separately.

#### Synchronization and privacy

Persist the pin, verified ancestry and all known heads. Restore them before
authorizing work. Keep listening for updates and retry missing deliveries
privately. A new device needs an authenticated pin and verified history
before using a current grant. A relay can withhold a removal. Silence or a
timeout cannot establish fresh membership. Defer sensitive writes when
history is incomplete or conflicting.

New members can learn historical membership from ancestry. An external signer
may see plaintext, and relays can observe recipients, sizes and timing. Removed
readers retain past data and keys. Protect future data with fresh keys after
a removal. Rewrapping a known content key cannot revoke it. An offline writer
that has yet to learn of a removal can still expose new data to old readers.

The [interoperability fixture](../fixtures/groups.json) contains signed
genesis, parallel revisions and a merge. Applying `left` and `right` in
either order must block grants until `merge` is applied. The Rust and
TypeScript wraps and encrypted resources then open at the merged head.
