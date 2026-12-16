# Posting and following across Nostr clients

*Design proposal for [identity continuity](../nips/identity-continuity.md).
The private list changes below need new client support.*

## One post, one signer

Keep using your public npub for [kind 0 metadata](https://github.com/nostr-protocol/nips/blob/master/01.md)
and posts to existing followers. Devices can request signatures through
[NIP-46](https://github.com/nostr-protocol/nips/blob/master/46.md).
Check the returned signer, signature and every event field against the
request. If the signer is offline, queue the draft. Never switch authors
silently.

Signing twice under different keys splits replies across two
[threads](https://github.com/nostr-protocol/nips/blob/master/10.md).
Publish one signed event to all relays. Keep device approvals private.
When a device leaves, revoke its signer access separately. If it copied
the private key, it can still post.

## Two kinds of follow

- **Follow key** stays with that pubkey. Old clients cannot follow a
  change of signing key automatically.
- **Follow profile** pins the UUID and founding event ID. The follow
  survives rotation and [accepted recovery](../nips/identity-continuity.md#when-no-admin-can-act).
  Let the viewer choose posting keys from active app
  enrollments and [social links signed by both sides](../nips/identity-continuity.md#social-links-and-recovery).
  Ask before including a new key. A stolen admin could link a stranger.
  Stop including a key on removal or unlink. Show the actual signer,
  respect mutes and keep any separate key follow.

Speaking for a profile requires [separate proof](../nips/identity-continuity.md#who-actually-vouched).
Grouping posts never transfers public followers, trust scores or file access.

## Which list fits?

- A [NIP-51 follow set](https://github.com/nostr-protocol/nips/blob/master/51.md)
  works for pubkeys under one signer. Each update replaces the set.
- Bea can include herself, Alice and Bob in a small private
  [group](../nips/fact-events.md#groups) with herself as admin. Omit
  `epoch`. Keep the roster on Bea's devices. Sending it to members
  would reveal her list. Ignore Bea's own keys when counting support.
  She can still follow another admin. Concurrent edits need a merge.
  Each revision signs the full list, which can exceed the
  [delivery limit](../nips/fact-events.md#private-delivery).
- For personal follows, reuse the encrypted channel between active
  devices from [private contact sync](./private-contact-memory.md).
  Send the signed edits below in a new message type. A simple `followed`
  field cannot prove which device made an edit. One device can also
  exhaust the shared counter and block unrelated changes.

Editing personal follows never changes a sharing group or grants file access.

## Signed edits and snapshots

One private [kind 7368 event](../nips/fact-events.md#operation-links)
can change several entries. This batch adds Alice's profile and Bob's
key and drops Carol's key. Everyone else stays.

```json
[
  ["i", "list:<random-id>", "subject"],
  ["type", "list_change"],
  ["schema", "1"],
  ["editor", "<owner-uuid>", "<founding-id>", "<add-id>", "<acceptance-id>"],
  ["client_nonce", "<16 random bytes in lowercase hex>"],
  ["e", "<previous-change-id>", "", "prev"],
  ["add", "profile", "<alice-uuid>", "<alice-founding-id>"],
  ["seen_name", "profile", "<alice-uuid>", "<alice-founding-id>", "display_name", "Alice Chen"],
  ["add", "key", "<bob-pubkey>"],
  ["seen_name", "key", "<bob-pubkey>", "name", "bob"],
  ["remove", "key", "<carol-pubkey>"]
]
```

Encrypt whole signed events and snapshots for the owner's devices.
Even search tags can reveal contacts. Relays can still see which authors
a client requests together.

1. Check signature, list, owner and editor. Only `add` and `remove`
   change entries. Require the exact target shapes above, lowercase
   hyphenated UUIDs and 64 lowercase hex digits for IDs and keys.
   Reject malformed or repeated targets before normalization. A key and
   profile remain distinct even when linked.
2. Link all reviewed heads with `prev`, none on the first edit. Only
   a merge of two or more heads may have no edits. Reject cycles.
   Check all parents before answering any lookup. A missing edit may
   unfollow Alice even if its child only adds Bob. Keep gaps pending.
3. For each target, discard a change if a later edit of that target
   links back to it through `prev`. Concurrent edits to different entries
   both survive. For one entry, removal wins a tie. Show the conflict
   and offer to follow again after seeing both branches. Ignore dates
   and arrival order. A whole-event `replace` would erase unrelated edits.
4. Merge to one verified head before saving a snapshot. Keep each
   target's surviving changes and IDs, including removals. Replay
   descendants from that head. Fetch history for older forks.
   A [kind 37368 snapshot](../nips/fact-events.md#snapshots) can point
   to the head. Verify the state from history or a trusted checkpoint.
   Never infer removal from omission.

## Remember who you followed

A private `add` can include a separate `seen_name` tag for each public
field shown at the time (`name` or `display_name`). Repeat the exact
target, then the field and the text the viewer saw. Omit blank fields,
generated labels and private nicknames. Read the original signed text
before any identifier normalization. Use hints only from verified,
accepted edits with a surviving `add` for that exact target in the
same event. Ignore duplicate hints for the same target and field.
Hints never change follows.

Keep [contact memory](./private-contact-memory.md) per viewer, target
and field. An observation can fill an empty record. A repeat follow,
a new device or a profile update cannot overwrite an accepted name.
If observations conflict, show both for review. Keep the accepted name
visible alongside the proposed change and the stable key or profile.
Recheck the exact name before accepting. Keep the history private.
A matching name proves no one's identity.

**Accept privately** updates only the viewer's record. For private
follows and favorites, stop there.

Offer **Accept and vouch publicly** only after verifying that the same
account currently follows this exact UUID and founding ID publicly.
Preview the signer, profile and exact [name claim](../nips/identity-continuity.md#people-attest-to-attributes).
Recheck before signing. A stale cache, timeout, conflict or missing
history leaves only the private option. A kind 3 key follow or an old
name claim cannot establish a public profile follow. This draft defines
only private profile follows, so clients using it alone keep vouching off.

Never publish the follow event, previous name, favorite status or private
label. A public follow never authorizes automatic name endorsements.

## Who can edit after a phone is lost?

The owner pins the list ID, purpose, continuity v1 profile and first
edit in a private signed policy. Record each approved app enrollment
and who checked it. Verify `editor` against that exact approval.
Editing alone never permits adding editors. The owner must directly
check each new device before giving it the list and a signed checkpoint.
Profile roles and device claims cannot approve list editors.

A stolen phone can backdate an edit that drops every follow. On removal,
hold editors approved only through that phone, including indirect
approvals. Two such editors cannot clear each other. On an independently
confirmed device, record the affected enrollments and last reviewed
list heads together. Keep their edits only in that history. Ignore
their other additions and removals. Review dependent edits and
recheck held devices directly. Rotate the sync key. The phone retains
what it read.
Pause on disputed policy or history. Social recovery keeps incoming
profile follows but grants no access to the private list. If no editor
survives, start a new list from a snapshot the owner reviews.

## Using an old client too

A [kind 3 event](https://github.com/nostr-protocol/nips/blob/master/02.md)
replaces the public account's entire list. Never send a delta as kind 3.
Show each follow's sources. Warn if unfollowing privately leaves a public
key follow, or vice versa.

Never export private choices automatically or expand profiles to device
keys. Let the user select exact keys. Start from the latest verified
list. Preserve unrelated entries, order, hints and content.
Show the proposed public changes. Recheck the
base before signing and reconcile changes or gaps first. An old client
can still overwrite the list, so check again after publishing.

[Signed examples](../ts/tests/followChanges.test.ts) cover offline edits,
missing history, snapshot replay and removed editors.
