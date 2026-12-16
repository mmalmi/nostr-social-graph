# Keeping an attested identity graph in memory

*Proposed design for [identity continuity](../nips/identity-continuity.md).
The queries below illustrate behavior.*

Bea can follow Alice's **key**, follow a verified **profile** across
key changes, or remember a **person** across profiles. These choices
can coexist. Replacing a phone should never rewrite Bea's public follows.

## What to store

Keep the existing web of trust (WoT) unchanged. Key-only clients need
no extra storage, subscriptions or migration. A new key gains public
followers only when they sign updated follow lists. Never publish a
[profile follow](./nostr-compatibility.md) as a list of device keys.

An [identity without keys](../nips/identity-continuity.md#what-survives-a-key-change)
needs only a UUID and the viewer's chosen attributes. Keep local IDs
private. Index shared facts by subject and signer. A UUID match alone
never merges records or creates a web of trust node.

For signed profiles, load evidence on demand into three maps.

| Look up | Return |
| --- | --- |
| Founding event ID | Verified UUID, continuity version and verified roster histories by root, with heads, forks, removals and enrollments |
| Pubkey | All accepted enrollments, with profile, purpose, add ID and status |
| Founding ID and attribute | Claims by ID, including values, signer, issuer proof, disputes and withdrawals |

Check each UUID against its founding event. Save who approved each
enrollment, its permissions and acceptance IDs separately from the
history links. Index a key only after it accepts or signs its own
founding event. Anyone can mention a key. One key can join several
profiles. Never merge them or infer links through shared keys.

Keep [device checks](../nips/identity-continuity.md#can-another-device-vouch-for-mine)
by checker and target add IDs. Recheck both ends when either changes.
An independent check can preserve an eligible device through a loss.
It never creates a new trusted checker.

Join the maps to the WoT by full pubkey at read time. Never insert keys
just to look them up. [Rust](../rust/crates/nostr-social-graph/src/storage.rs)
and [TypeScript](../ts/src/UniqueIds.ts) integer IDs can change on load
or [reprojection](../ts/src/projectSocialGraph.ts). A contact can
link to zero or more verified profiles without changing its local ID.

Keep each viewer's [contacts](./private-contact-memory.md), private proofs,
pins, accepted roster roots, follows, mutes, witness preferences and holds separate. Switch views
with the account. Share only public evidence. Keep private data out of
exports, diagnostics and search tags. Looking up even a public UUID can
tell a relay whom you track.

## What to show

- **Which profile uses this key?** Suggest a profile only for one clear
  social link signed by both sides. Drop the suggestion on unlink,
  ambiguity or missing evidence. Never redirect a pin. Show previous
  links, mutes and reports against the original key.
- **Who can speak for this profile?** Check the pinned history, current
  rights and local holds. A successor with `attest` can sign profile
  claims. Storage, recovery and social links grant no such right.
- **Whose posts appear?** Use the [posting keys the viewer chose](./nostr-compatibility.md#two-kinds-of-follow).
  Attribute notes to the actual signer. Profile mutes survive rotation.
  Key mutes apply even in profile results.
- **Who supports this name?** Show the viewer's label first, then trusted
  witnesses, self-descriptions and history. Include conflicting values,
  sources, proof IDs, disputes and status. Count one voice per recognized
  person per value before computing reputation. Unknown sources add no trust.

Never turn these answers into follows, merged aliases, PageRank seeds,
[trusted authors](../ts/src/trustedAuthors.ts) or group grants. All devices
share one profile quota. After [social recovery](../nips/identity-continuity.md#when-no-admin-can-act),
keep the profile, follow and chosen attributes. Change only that viewer's
accepted root. Keep earlier signers and decisions in history. A friend's
`not_device` claim can flag a lost enrollment without naming a successor.

## Keeping results current

1. Load pinned or requested profiles. For [public discovery](../nips/fact-events.md#finding-public-facts),
   try separate kind `7368` filters for the signing key (`authors`)
   and mentions (`#p`). Follow candidate UUIDs with `#i`. Check the
   founding ID and consent. Bound requests, depth, pending bytes and
   work per source. A partial lookup cannot prove uniqueness.
2. Check signatures and raw tags. Deduplicate by event ID. Fetch missing
   proofs and keep early withdrawals. A timeout leaves the answer pending.
3. On new evidence, mark affected results pending and increment the
   profile version. Update its roster and key index together. Before
   returning a cached claim, recheck subject and issuer versions and
   viewer settings. A revoked device must lose its voice immediately.
   Changing viewer preferences or the WoT root affects only that view.
4. Save signed history, pins, conflicts, withdrawals, removals and
   checkpoints before evicting rows. Reload missing evidence before use.
   Losing a cache entry must never restore a key or claim.

The [sizing experiment](../scripts/measure-identity-index.mjs) used about
11 MiB of extra JavaScript heap for 2,000 profiles, 10,000 keys and
20,000 claims on Node 26.13.1. Run
`node --expose-gc scripts/measure-identity-index.mjs` in a fresh process.
This measures synthetic rows after garbage collection. It excludes the
WoT, proofs, forks, withdrawals, pending events and private state.
