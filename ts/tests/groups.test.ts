import * as nip44 from 'nostr-tools/nip44';
import { type Event, type EventTemplate, finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { expect, test } from 'vitest';

import fixture from '../../fixtures/groups.json';
import {
  EpochKey,
  genesisDraft,
  Group,
  type GroupSigner,
  openDelivery,
  wrapDelivery,
} from '../src/groups.js';

const secret = (n: number) => new Uint8Array(32).fill(n);
const [a, b, c, d] = [1, 2, 3, 4].map(n => getPublicKey(secret(n)));
const roster = { admins: [a, b], members: [a, b, c] };
const sign = (t: EventTemplate, n = 1) => finalizeEvent(structuredClone(t), secret(n));
function signer(n: number): GroupSigner {
  const conversation = (p: string) => nip44.getConversationKey(secret(n), p);
  return {
    getPublicKey: async () => getPublicKey(secret(n)),
    signEvent: async e => sign(e, n),
    nip44: {
      encrypt: async (p, m) => nip44.encrypt(m, conversation(p)),
      decrypt: async (p, m) => nip44.decrypt(m, conversation(p)),
    },
  };
}

function group(key?: EpochKey) {
  const genesis = sign(genesisDraft(roster, 1, key?.id));
  return new Group(genesis, genesis.id);
}

test('peers can remove the founder, who cannot grant themselves authority again', () => {
  const g = group();
  const next = g.draft(g.heads, { admins: [b], members: [b, c] }, 0);
  expect(() => g.apply(sign(next, 3))).toThrow(/Unauthorized/);
  expect(g.apply(sign(next, 2))).toBe(true);
  expect(g.current.members).not.toContain(a);
  expect(() => g.apply(sign(g.draft(g.heads, roster, 99)))).toThrow(/Unauthorized/);
  expect(() => g.draft([g.id], roster, 2)).toThrow(/Stale/);
  expect(() => g.draft(g.heads, roster, 2, new EpochKey().id)).toThrow(/mode/);
});

test('genesis must be pinned and signed by the founder and the protected owner cannot be changed', () => {
  const draft = genesisDraft({ ...roster, owner: a }, 1);
  const event = sign(draft);
  expect(() => new Group(event, fixture.genesis.id)).toThrow();
  const wrong = sign(draft, 2);
  expect(() => new Group(wrong, wrong.id)).toThrow();
  const g = new Group(event, event.id);
  expect(() => g.draft(g.heads, roster, 2)).toThrow();
  expect(() => g.draft(g.heads, { ...roster, owner: b }, 2)).toThrow();
  const valid = g.draft(g.heads, { ...roster, owner: a }, 2);
  valid.tags.pop();
  expect(() => g.apply(sign(valid, 2))).toThrow(/permanent/);
});

test('a keyed group can rotate admins, while changing its owner needs a fresh invitation', () => {
  const peers = group(new EpochKey());
  const stepDown = peers.draft(peers.heads, { ...roster, admins: [b] }, 2, new EpochKey().id);
  expect(peers.apply(sign(stepDown))).toBe(true);
  expect(peers.current.admins).toEqual([b]);

  const old = sign(genesisDraft({ ...roster, owner: a }, 1, new EpochKey().id));
  const owned = new Group(old, old.id);
  for (const next of [roster, { ...roster, owner: b }]) {
    expect(() => owned.draft(owned.heads, next, 2, new EpochKey().id)).toThrow(/permanent/);
    const replacement = sign(genesisDraft(next, 2, new EpochKey().id), 2);
    expect(() => new Group(replacement, owned.id)).toThrow();
    expect(new Group(replacement, replacement.id).id).toBe(replacement.id);
  }
});

test('reject malformed roles, keys, ambiguous tags and changed events despite cached verification', () => {
  expect(() => genesisDraft({ ...roster, admins: [] }, 1)).toThrow();
  expect(() => genesisDraft({ ...roster, admins: [d] }, 1)).toThrow();
  expect(() => genesisDraft({ ...roster, members: [a, a, b] }, 1)).toThrow();
  expect(() => genesisDraft({ ...roster, members: [a, b, 'f'.repeat(64)] }, 1)).toThrow();
  const g = group();
  const valid = g.draft(g.heads, roster, 4);
  const changed = sign(valid);
  changed.tags.push(['admin', c]);
  expect(() => g.apply(changed)).toThrow();
  for (const extra of [['admin', a], ['owner'], ['type', 'other'], ['e', g.id, '', 'replace']]) {
    expect(() => g.apply(sign({ ...valid, tags: [...valid.tags, extra] }))).toThrow();
  }
  expect(g.current.id).toBe(g.id);
  expect(() => (g.current.admins as string[]).push(c)).toThrow();
  const copy = g.event(g.id);
  copy.tags.length = 0;
  expect(g.event(g.id).tags.length).toBeGreaterThan(0);
});

test('concurrent changes pause access in either order until all parents authorize the merge', () => {
  for (const order of [
    [fixture.left, fixture.right],
    [fixture.right, fixture.left],
  ]) {
    const g = new Group(fixture.genesis, fixture.genesis.id);
    expect(() => g.apply(fixture.merge)).toThrow(/Missing/);
    g.apply(order[0]);
    expect(g.apply(order[0])).toBe(false);
    g.apply(order[1]);
    expect(() => g.current).toThrow(/conflict/);
    expect(() => g.apply(sign(fixture.merge, 3))).toThrow(/Unauthorized/);
    expect(g.apply(fixture.merge)).toBe(true);
    expect(g.current.depth).toBe(2);
    expect(g.current.members).toEqual([a, b, d].sort());
    expect(() => g.draft(g.heads, g.current, 10, new EpochKey(secret(10)).id)).toThrow(/Reused/);
  }
});

test('an admin removed on one branch cannot merge the other branch over it', () => {
  const g = group();
  const remove = sign(g.draft(g.heads, { ...roster, admins: [a] }, 2));
  const other = sign(g.draft(g.heads, roster, 999), 2);
  g.apply(remove);
  g.apply(other);
  const merge = g.draft(g.heads, { ...roster, admins: [a] }, 3);
  expect(() => g.apply(sign(merge, 2))).toThrow(/Unauthorized/);
  expect(g.apply(sign(merge, 1))).toBe(true);
});

test('opens the Rust gift wrap and authenticated resource, bound to the exact group head', async () => {
  const g = new Group(fixture.genesis, fixture.genesis.id);
  const delivery = await openDelivery(signer(4), fixture.rustWrap);
  expect(delivery.sender).toBe(b);
  expect(() => delivery.keyFor(g)).toThrow();
  g.apply(fixture.left);
  g.apply(fixture.right);
  g.apply(delivery.event);
  const key = delivery.keyFor(g);
  const ciphertext = Buffer.from(fixture.rustCiphertext, 'hex');
  expect(new TextDecoder().decode(await key.open(g, fixture.resource, ciphertext))).toBe('from Rust');
  await expect(key.open(g, 'other', ciphertext)).rejects.toThrow();
  ciphertext[0] ^= 1;
  await expect(key.open(g, fixture.resource, ciphertext)).rejects.toThrow();
});

test('keys rotate on membership changes, persist across writes and stay out of public tags', async () => {
  const k = new EpochKey();
  const g = group(k);
  const wrap = await wrapDelivery(g, signer(1), c, k);
  expect(wrap.tags).toEqual([['p', c]]);
  expect(JSON.stringify(wrap)).not.toContain(a);
  await expect(openDelivery(signer(2), wrap)).rejects.toThrow();
  const bad: Event = { ...wrap, content: wrap.content + 'x' };
  await expect(openDelivery(signer(3), bad)).rejects.toThrow();
  const delivery = await openDelivery(signer(3), wrap);
  const grant = delivery.keyFor(g);
  expect(grant.id).toBe(k.id);
  const msg = secret(42);
  const one = await k.seal(g, 'repo', msg);
  expect(await k.seal(g, 'repo', msg)).not.toEqual(one);
  expect(await grant.open(g, 'repo', one)).toEqual(msg);
  await expect(k.open(group(k), 'repo', one)).rejects.toThrow();
  const next = new EpochKey();
  expect(() => g.draft(g.heads, roster, 2)).toThrow();
  expect(() => g.draft(g.heads, roster, 2, k.id)).toThrow();
  g.apply(sign(g.draft(g.heads, { members: [a, b], admins: [a, b] }, 2, next.id)));
  expect(() => delivery.keyFor(g)).toThrow();
  await expect(grant.open(g, 'repo', one)).rejects.toThrow();
  await expect(wrapDelivery(g, signer(1), c, next)).rejects.toThrow();
  await expect(wrapDelivery(g, signer(1), b, next, g.id)).rejects.toThrow();
  await expect(wrapDelivery(g, signer(3), b, next)).rejects.toThrow();
});

test('send a missing signed parent privately without its old key', async () => {
  const g = new Group(fixture.genesis, fixture.genesis.id);
  g.apply(fixture.right);
  const gift = await wrapDelivery(g, signer(2), d, undefined, g.id);
  const delivery = await openDelivery(signer(4), gift);
  const copy = new Group(delivery.event, fixture.genesis.id);
  expect(() => delivery.keyFor(copy)).toThrow();
  copy.apply(fixture.right);
  expect(copy.current.id).toBe(g.current.id);
});

test('never release a gift when the roster changes during an extension prompt', async () => {
  const key = new EpochKey();
  const g = group(key);
  const admin = signer(1);
  const encrypt = admin.nip44.encrypt;
  admin.nip44.encrypt = async (recipient, plaintext) => {
    const next = new EpochKey();
    g.apply(sign(g.draft(g.heads, { admins: [a], members: [a] }, 2, next.id)));
    return encrypt(recipient, plaintext);
  };
  await expect(wrapDelivery(g, admin, c, key)).rejects.toThrow(/changed/);
});

test('reject a bad seal even when a relay presents a valid outer gift wrap', async () => {
  const g = group();
  const reader = signer(3);
  const gift = await wrapDelivery(g, signer(1), c);
  const decrypt = reader.nip44.decrypt;
  let calls = 0;
  reader.nip44.decrypt = async (sender, encrypted) => {
    calls++;
    const seal = JSON.parse(await decrypt(sender, encrypted));
    return JSON.stringify({ ...seal, sig: '0'.repeat(128) });
  };
  await expect(openDelivery(reader, gift)).rejects.toThrow(/Invalid signed/);
  expect(calls).toBe(1);
});
