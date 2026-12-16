# Posting and following across Nostr clients

*Design proposal for [identity continuity](../nips/identity-continuity.md).*

## One post, one signer

Keep an existing npub to reach its followers. Use it for public notes
and [kind 0 metadata](https://github.com/nostr-protocol/nips/blob/master/01.md).
Devices can request signatures through [NIP-46](https://github.com/nostr-protocol/nips/blob/master/46.md).
Verify the returned author, content, tags and signature. If the signer is
offline, queue the draft. Never silently change authors.

A different signer means a different event ID and a separate
[reply thread](https://github.com/nostr-protocol/nips/blob/master/10.md).
Publish the same signed event to all relays. Keep device approvals private.
Give a device its own public profile only to post as a separate author.

## Two kinds of follow

- **Follow key** stays with that pubkey. Old clients cannot follow a
  change of signing key automatically.
- **Follow profile** pins the UUID and founding event ID. Show notes from
  verified social links with their actual signers. Show key changes and
  respect mutes. Public follows, trust scores and grants never transfer.

## A group can be just a list

Bea can create a [group](../nips/fact-events.md#groups) with herself,
Alice and Bob as members and herself as admin. Omit `epoch`. There's no
shared read key to distribute. Bea can use the roster for her feed
without inviting Alice or Bob, notifying them or giving them file access.
She can hide her own posts. Ignore self-links when counting support.

This works today for a private list of pubkeys. `group_roster_v1` requires
admins to be members and signs a complete roster per revision. Keep that
format for existing groups. The extension below adds profile targets
and incremental edits. It requires new client support.

## Snapshots and changes

Use one [Fact Events](../nips/fact-events.md) format for private lists.
A kind `7368` change names only the affected entries. This batch adds
Alice's profile and Bob's key and drops Carol's key. Everyone else stays.

```json
[
  ["i", "list:<random-id>", "subject"],
  ["type", "list_change"],
  ["schema", "1"],
  ["issuer", "<owner-uuid>", "<founding-id>", "<add-id>", "<acceptance-id>"],
  ["client_nonce", "<16 random bytes in lowercase hex>"],
  ["e", "<previous-change-id>", "", "prev"],
  ["add", "profile", "<alice-uuid>", "<alice-founding-id>"],
  ["add", "key", "<bob-pubkey>"],
  ["remove", "key", "<carol-pubkey>"]
]
```

Pin the list ID, owner profile, purpose and authorized editors together.
Verify each signature and exact editor enrollment. Profile admin or
`attest` alone gives no editing right. Encrypt the signed history and snapshots for
the owner's devices. Keep it private from the people it names.

1. Link all reviewed heads with `prev`, none on the first edit. Require the
   same list and owner throughout. Reject cycles and repeated targets in
   one edit. Hold changes with missing proofs or parents.
2. Resolve each target separately. An edit supersedes changes to that
   target reachable through its parents. Concurrent edits to different
   targets both survive. For one target, removal wins a tie. To follow
   again, explicitly add it after seeing both branches. Ignore dates and
   arrival order. Never use `replace` on a batch to drop one entry.
3. Cache a full snapshot at the verified heads. Save each target's latest
   changes, including removals and their IDs. Apply later changes and
   reconcile late branches against that history. A signed kind `37368`
   snapshot can advertise heads. Trust it only after verifying the same
   state from history or a previously verified checkpoint. An omitted
   entry never proves removal.
4. Retain removals across restart and replay. A removed device cannot add
   new follows. If authority is disputed, ask a surviving authorized
   device to confirm the affected choices. Never revive an older follow
   by discarding a later removal.

For example, Bea follows Alice and Bob. Offline, her phone drops Alice
while her laptop adds Carol. After sync she follows Bob and Carol.
See the [signed examples](../ts/tests/followChanges.test.ts).

A list edit grants no access. Sharing files still requires explicit
approval of an audience and a signed group roster with a fresh epoch key
on every membership change.

## Using an old client too

A [kind 3 event](https://github.com/nostr-protocol/nips/blob/master/02.md)
replaces the public account's entire list. Never send a delta as kind 3.
Show each follow's sources. Removing a public key follow leaves a private
profile follow intact.

To update the public list, let the user select exact keys. Fetch the
latest verified list, preserve unrelated entries, order, hints and
content, then show the changes. Recheck the base before signing a complete
list as the public account. If the base changed or is incomplete, reconcile
first. A concurrent old client can still overwrite it. Check again after
publication. Never silently map a profile to all its devices.
