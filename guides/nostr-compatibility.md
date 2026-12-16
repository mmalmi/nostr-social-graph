# Posting and following across Nostr clients

*Draft for [identity continuity](../nips/identity-continuity.md). Private list edits need new client support.*

## One post, one signer

Use your public npub for [kind 0 metadata](https://github.com/nostr-protocol/nips/blob/master/01.md)
and posts to existing followers. Send one signed event to all relays.
Two signers split the [thread](https://github.com/nostr-protocol/nips/blob/master/10.md).

Devices can request signatures through [NIP-46](https://github.com/nostr-protocol/nips/blob/master/46.md).
Check signer, signature and every event field against the request.
Queue drafts while the signer is offline. Never silently switch authors.
Keep approvals private. Revoke signer access separately on device removal.
Copied keys still work.

## Two kinds of follow

- **Follow key** stays with that pubkey, as in older clients.
- **Follow profile** pins UUID and founding ID through rotation and
  [accepted recovery](../nips/identity-continuity.md#when-no-admin-can-act).
  Ask before including each active app key or [mutually signed social link](../nips/identity-continuity.md#social-links-and-recovery).
  A stolen admin could link a stranger. Drop removed or unlinked keys
  but preserve separate key follows.

Show signers and respect mutes. Grouping transfers no public followers,
trust scores or file access. Profile authority needs [separate proof](../nips/identity-continuity.md#who-actually-vouched).

## Which list fits?

- **One signer.** [NIP-51](https://github.com/nostr-protocol/nips/blob/master/51.md)
  replaces the entire pubkey set.
- **Small private [group](../nips/fact-events.md#groups).** Bea can administer
  her list and follow herself or another admin. Ignore her keys when
  counting support. Omit `epoch`. Keep rosters on her devices to hide
  them from members. Merge concurrent edits. Full signed lists may exceed
  [delivery limits](../nips/fact-events.md#private-delivery).
- **Personal follows.** Send signed edits between active devices in a new
  encrypted [contact sync](./private-contact-memory.md) message type.
  A `followed` flag cannot prove authorship. One device could exhaust
  a shared counter and block unrelated changes.

Personal edits never change sharing groups or grant file access.

## Signed edits and snapshots

This private [kind 7368 edit](../nips/fact-events.md#operation-links)
adds Alice's profile and Bob's key and drops only Carol's key.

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

Encrypt entire signed edits and snapshots for the owner's devices.
Even search tags can reveal contacts. Relays see which authors you request together.

1. **Validate** signature, list, owner and editor. Only `add` and `remove`
   change follows. Reject repeated or malformed targets before normalization.
   Require the shapes above, lowercase hyphenated UUIDs and 64 lowercase
   hex digits for IDs and keys. Linked keys and profiles stay distinct.
2. **Trace** `prev` to every reviewed head, none initially. Only merges of two or
   more heads may omit edits. Reject cycles. Await and verify all parents before lookup.
   Bob's addition could hide a missing unfollow of Alice.
3. **Merge per target.** Supersede only that target's ancestors via `prev`.
   Whole-event `replace` would erase unrelated edits. Concurrent removal
   wins regardless of dates or arrival. Show conflicts and offer to follow
   again after reviewing both branches.
4. **Snapshot** surviving changes and IDs per target, including removals,
   at one verified merged head. Replay descendants. Fetch older forks'
   history. [Kind 37368](../nips/fact-events.md#snapshots) can name the
   head. Verify state against history or a trusted checkpoint. Omission
   never means removal.

## Remember who you followed

A private `add` can record displayed public fields (`name`, `display_name`).
In each `seen_name` repeat the exact target, field and text shown.
Skip blanks, generated labels and private nicknames. Read signed text
before normalization. Ignore duplicates per target and field, and hints
without a surviving `add` for that exact target in the same verified,
accepted edit. Hints never change follows.

Keep private [history](./private-contact-memory.md) per viewer, target
and field. Observations only fill blanks, even after pairing or following
again. Show competing names alongside the accepted name and stable key
or profile. Recheck the exact name before accepting. A matching name
proves no one's identity.

- **Accept privately** updates only the viewer's record. It's the only
  option for private follows, favorites or uncertain visibility.
- Offer **Accept and vouch publicly** only after verifying this account
  publicly follows the exact UUID and founding ID. Preview signer, profile
  and [name claim](../nips/identity-continuity.md#people-attest-to-attributes).
  Recheck the public follow before signing. Stale data, gaps, conflicts,
  timeouts, kind 3 key follows and old name claims cannot qualify.
  This draft defines only private profile follows, so clients using it
  alone keep this option off.

Never endorse automatically or publish the follow event, previous name,
favorite status or private label.

## Who can edit after a phone is lost?

The owner's private signed policy pins list ID, purpose, continuity v1 profile,
first edit and approved app enrollments with their checkers. Match
`editor` exactly. The owner directly checks each new device before
sharing the list and signed checkpoint. Editing rights, profile roles
and device claims cannot authorize editors.

A stolen phone can backdate an edit dropping every follow. On removal,
hold editors approved solely through the phone, even indirectly. They
cannot clear each other.

1. On an independently confirmed device, record affected enrollments
   with the last reviewed heads. Accept their edits only in that history.
2. Review dependent edits, recheck held devices directly and rotate the
   sync key. Past data remains exposed. Pause on disputed policy or history.
3. Without surviving editors, rebuild from an owner-reviewed snapshot.
   Social recovery preserves incoming profile follows without restoring list access.

## Using an old client too

[Kind 3](https://github.com/nostr-protocol/nips/blob/master/02.md)
replaces the full public list. Never send deltas as kind 3.
Show each follow's sources. Warn if unfollowing privately leaves a public
follow or vice versa.

Let users select exact keys. Never expand profiles into device keys
or automatically export private choices. Preview changes against the latest
verified list, preserving unrelated entries, order, hints and content.
Recheck and reconcile gaps or changes before signing. Check again after
publishing for overwrites by older clients.

[Signed examples](../ts/tests/followChanges.test.ts) cover offline edits,
missing history, snapshot replay and removed editors.
