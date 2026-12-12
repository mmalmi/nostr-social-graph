# Nostr groups

A signed roster for Nostr account or device keys. Groups can have several equal
admins, with an optional permanent owner. Applications decide what membership
permits. The library has no relay, storage, identity profile or social ranking
requirement.

Use the Rust crate `nostr-groups` or the TypeScript entry point
`nostr-social-graph/groups`. Rust can disable the default `sharing` feature for
roster verification alone. This is an experimental profile of kind 7368. It
does not change existing app protocols.

## Create and share

Keep signed rosters private. Only send the outer gift wrap through a relay.
The example uses a signer with the NIP-07 methods `getPublicKey`, `signEvent`
and `nip44.encrypt/decrypt`. An adapter can forward them to a NIP-46 signer.

```ts
import { Group, EpochKey, genesisDraft, wrapDelivery } from 'nostr-social-graph/groups';

const admin = await signer.getPublicKey();
const roster = { members: [admin, reader], admins: [admin] };
const key = new EpochKey();
const first = await signer.signEvent(genesisDraft(roster, now, key.id));
const group = new Group(first, first.id);
const gift = await wrapDelivery(group, signer, reader, key);
const encrypted = await key.seal(group, 'stories/' + admin + '/42', bytes);
```

For membership alone, omit the key and its digest. To protect a founder, set
`owner` to the founding signer's key in the first roster. All admins must be
members. Use lowercase hex public keys, including for devices.

```rust
use nostr::{Keys, Timestamp};
use nostr_groups::{Group, Roster, genesis_draft};

let signer = Keys::generate();
let admin = signer.public_key();
let roster = Roster {
    members: [admin].into(),
    admins: [admin].into(),
    owner: None,
};
let first = genesis_draft(admin, &roster, Timestamp::now(), None)?
    .sign_with_keys(&signer)?;
let pinned_id = first.id;
let group = Group::new(first, pinned_id)?;
assert!(group.current()?.roster.admins.contains(&admin));
# Ok::<(), anyhow::Error>(())
```

## Receive and update

Authenticate the founding event ID through an invitation or another trusted
channel. A sender can always invent a new group. Never derive trust from a
group name, subject, timestamp or unverified delivery.

```ts
import { Group, openDelivery } from 'nostr-social-graph/groups';

const delivery = await openDelivery(readerSigner, gift);
const group = new Group(delivery.event, pinnedId); // founding revision
const key = delivery.keyFor(group);
const bytes = await key.open(group, 'stories/' + admin + '/42', encrypted);
```

For a later revision, call `group.apply(delivery.event)` before `keyFor`.
Check for missing ancestors and fetch them privately in parent-first order.
An admin can send an earlier revision to a current member with
`wrapDelivery(group, signer, member, undefined, revisionId)`. This reveals
historical membership to newcomers. It carries no old keys. Use the same
procedure to sync a new device. Storage, retries and synchronization are the
caller's responsibility.

Retain the pinned ID, all accepted signed revisions and the latest known heads
in durable storage. Rebuild and compare heads on restart. A relay can withhold
a newer removal. Keep listening, and pause sensitive work if history is
incomplete. No local verifier can prove it has seen every update.

```ts
const reviewed = group.heads;
const next = new EpochKey();
const update = await signer.signEvent(group.draft(reviewed, newRoster, now, next.id));
group.apply(update);
if (group.current.id !== update.id) throw new Error('Review new changes');
```

Have a continuing admin generate the new key and deliver it to each remaining
member, including admins who need it on another device. Use a fresh key for every roster edit, including merges.
Ordinary writes reuse that epoch without contacting a signer for each reader.
A removed reader retains old plaintext, keys and ciphertext. Encrypt new data
with fresh content keys. Rewrapping an already-known content key cannot revoke
it. Verify the publisher's signature and application permissions independently.
Any reader with an epoch key can produce a valid ciphertext.

## Wire format and conflict rules

- An inner [fact operation](https://github.com/mmalmi/nostr-social-graph/blob/master/nips/fact-events.md)
  is a signed kind 7368 event with empty content. Tags in order are
  `["i","group:<32 random bytes in hex>","subject"]`, `["type","group_roster_v1"]`,
  zero or more `["e",parentId,"","replace"]`, all `["member",key]`, all
  `["admin",key]`, optional `["owner",key]` and optional `["epoch",sha256Hex]`.
  Repeated fields are sorted uniquely by lowercase hex. Reject unknown tags.
  Each operation supplies the complete next roster.
- The founding event has no parents. Its ID pins the group. Every update keeps
  the subject, ownership policy and encryption mode. Its signer must be an
  admin of **every** named parent. Depth follows parent links. Timestamps never
  decide conflicts. A duplicate is a no-op.
- Concurrent heads stop current access checks. Review all branches and sign a
  fresh roster naming all heads. A previously authorized admin can cause a
  conflict by signing from an older state. Without a trusted common admin,
  create a new group and distribute its new pin. A permanent owner cannot be
  demoted or transferred. Loss or theft of that key has no automatic recovery.
- Private delivery uses a [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md)
  gift wrap addressed to one recipient. The enclosed kind 7368 rumor has
  `["i",genesisId,"subject"]`, `["type","group_delivery_v1"]`, `["p",recipient]`
  and JSON content `{"event":signedRevision,"key":hexOrNull}`. The group signer
  sees plaintext. Relays see a recipient, size and timing. The library limits
  the outgoing rumor to 40,000 bytes for nested [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md)
  v2 envelopes. Use another authenticated private transport for larger rosters.
- Each keyed revision commits to SHA-256 of a random 32-byte secret. Never
  reuse it across groups. Grants require a current admin, a current recipient,
  the exact head, the pinned group and the matching digest. Payloads use
  AES-256-GCM with a random 12-byte nonce, followed by ciphertext and a
  16-byte tag. Associated data is compact UTF-8 JSON
  `["nostr-groups/v1",genesisId,headId,resource]`. Choose a stable, nonempty
  printable ASCII resource without spaces including app, publisher and object.
  Rotate well before 2³² encryptions per key across all writers.
