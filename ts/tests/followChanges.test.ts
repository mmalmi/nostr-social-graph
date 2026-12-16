import { randomBytes } from 'node:crypto';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools';
import { expect, it } from 'vitest';
import { buildFactOpDraft, fact, parseFactOpEvent, type FactOp } from '../src/factEvents';
import {
  buildIdentityKeyAcceptanceDraft, buildIdentityRosterOpDraft, identityKey,
} from '../src/identityGraph';
import {
  approveContactName, emptyContactMemory, observeContactName, pendingContactName,
} from '../src/contactMemory';
import { genesisDraft, Group } from '../src/groups';

it('allows a private roster to include its own editor without a shared read key', () => {
  const signer = generateSecretKey();
  const self = new Set([getPublicKey(signer), getPublicKey(generateSecretKey())]);
  const followed = [getPublicKey(generateSecretKey()), getPublicKey(generateSecretKey())];
  const members = [...self, ...followed];
  // A co-editor can also be someone the owner wants to follow.
  const admins = [...self, followed[0]];
  const first = finalizeEvent(genesisDraft({ members, admins }, 1), signer);
  const group = new Group(first, first.id);
  expect(group.current.epoch).toBeUndefined();
  expect(new Set(group.current.admins)).toEqual(new Set(admins));
  expect(new Set(group.current.members.filter(k => !self.has(k)))).toEqual(new Set(followed));
});

// Signed examples with two explicitly approved editors. Roster validation,
// encrypted delivery and policy recovery belong to the calling application.
const subject = 'list:' + 'a'.repeat(64);
const uuid = '6b7f5df4-1d2d-43a7-9b87-873e41a2d99a';
const phone = generateSecretKey(), laptop = generateSecretKey();
const alice = ['profile', 'af2fa79d-dad8-4394-90ca-8b2f48fa26d1', 'c'.repeat(64)];
const bob = ['key', getPublicKey(generateSecretKey())];
const carol = ['key', getPublicKey(generateSecretKey())];

function enroll(key: Uint8Array, parent?: string) {
  const signerPubkey = getPublicKey(key);
  const add = finalizeEvent(buildIdentityRosterOpDraft({
    identity: uuid, signerPubkey: getPublicKey(phone), createdAt: 1, parents: parent ? [parent] : [],
    op: { op: 'add_key', key: identityKey(signerPubkey, {
      addedAt: 1, purposes: ['app'], capabilities: parent ? [] : ['admin'],
    }) },
  }), phone);
  const acceptance = finalizeEvent(buildIdentityKeyAcceptanceDraft({
    identity: uuid, signerPubkey, purposes: ['app'], rosterOpId: add.id, acceptedAt: 2,
  }), key);
  expect(verifyEvent(structuredClone(add)) && verifyEvent(structuredClone(acceptance))).toBe(true);
  return [add.id, acceptance.id];
}

const founder = enroll(phone);
const owner = [uuid, founder[0]];
const editors = new Map([
  [getPublicKey(phone), [...owner, ...founder]],
  [getPublicKey(laptop), [...owner, ...enroll(laptop, founder[0])]],
]);

function signEdit(key: Uint8Array, parents: FactOp[], changes: [string, string[]][],
  proof = editors.get(getPublicKey(key))!) {
  const draft = buildFactOpDraft(subject, [
    fact('type', ['list_change']), fact('schema', ['1']),
    fact('editor', proof),
    fact('client_nonce', [randomBytes(16).toString('hex')]),
    ...changes.map(([op, target]) => fact(op, target)),
  ], { prev: parents.map(p => p.opId) });
  // Private lists need no public search hints. Keep just the subject index.
  const tags = draft.tags.filter(t => t[0] !== 'p' && (t[0] !== 'i' || t[2] === 'subject'));
  return finalizeEvent({ ...draft, tags, created_at: 42 }, key);
}

// Check raw target tags before the generic parser can normalize duplicates.
function readEdit(event: Event, allowed = editors) {
  if (!verifyEvent(structuredClone(event))) throw new Error('invalid signature');
  for (const [field, value] of [['type', 'list_change'], ['schema', '1']]) {
    const tags = event.tags.filter(t => t[0] === field);
    if (tags.length !== 1 || tags[0].length !== 2 || tags[0][1] !== value) throw new Error('wrong format');
  }
  const expected = allowed.get(event.pubkey);
  const proofs = event.tags.filter(t => t[0] === 'editor');
  if (!expected || proofs.length !== 1 || JSON.stringify(proofs[0].slice(1)) !== JSON.stringify(expected)) {
    throw new Error('unapproved editor enrollment');
  }
  const seen = new Set<string>();
  for (const [action, ...values] of event.tags) {
    if (action !== 'add' && action !== 'remove') continue;
    const [kind, id, founding] = values;
    const hex = /^[a-f0-9]{64}$/;
    const profileId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
    if (!(kind === 'key' && values.length === 2 && hex.test(id)) &&
        !(kind === 'profile' && values.length === 3 && profileId.test(id) && hex.test(founding))) {
      throw new Error('invalid target');
    }
    const target = JSON.stringify(values);
    if (seen.has(target)) throw new Error('repeated target');
    seen.add(target);
  }
  const op = parseFactOpEvent(event);
  if (op.subject !== subject) throw new Error('wrong list');
  if (!seen.size && op.prev.length < 2) throw new Error('empty edit needs a merge');
  if (op.replace.length || op.dispute.length) throw new Error('only prev links are allowed');
  return op;
}

function edit(key: Uint8Array, parents: FactOp[], ...changes: [string, string[]][]) {
  return readEdit(signEdit(key, parents, changes));
}

// A local cache at a single verified head. The event IDs let us skip
// replays even if the cached state contains no live follows.
type Snapshot = {
  head: string;
  covered: Set<string>;
  entries: Map<string, Map<string, string>>;
};

// Keep only the changes for this target with no later edit of the same
// target on their branch. Walking through unrelated edits is essential.
function latest(events: FactOp[], target: string[], cache?: Snapshot) {
  const byId = new Map(events.map(e => [e.opId, e]));
  if (!cache && !byId.has(initial.opId)) return undefined;
  const cached = cache?.entries.get(JSON.stringify(target));
  const choices = new Map(cached);
  const superseded = new Set<string>();
  for (const e of byId.values()) {
    if (cache?.covered.has(e.opId)) continue;
    if (!e.prev.length && e.opId !== initial.opId) throw new Error('wrong first edit');
    const row = e.facts.find(f => ['add', 'remove'].includes(f.predicate) &&
      JSON.stringify(f.values) === JSON.stringify(target));
    if (row) choices.set(e.opId, row.predicate);
    // A missing parent can remove this target even if the child edits another.
    const pending = new Set(e.prev);
    for (const id of pending) {
      if (id === cache?.head) {
        if (row) cached?.forEach((_, change) => superseded.add(change));
        continue;
      }
      const parent = byId.get(id);
      if (!parent || id === e.opId) return undefined;
      if (row) superseded.add(id);
      parent.prev.forEach(next => pending.add(next));
    }
  }
  for (const id of superseded) choices.delete(id);
  return choices;
}

function follows(events: FactOp[], target: string[], cache?: Snapshot) {
  const choices = latest(events, target, cache);
  if (!choices) return 'pending';
  return choices.size > 0 && ![...choices.values()].includes('remove');
}

const initial = edit(phone, [], ['add', alice], ['add', bob]);
const drop = edit(phone, [initial], ['remove', alice]);
const other = edit(laptop, [initial], ['add', carol]);

// Only use a verified, admitted add. Generic fact normalization can
// lowercase a name that happens to look like a public key.
function observedName(accepted: FactOp[], event: Event, target: string[], field: 'name' | 'display_name') {
  // History has already passed editor and policy checks. Bind the raw
  // signed bytes to a surviving add before reading any name.
  const changes = latest(accepted, target);
  if (changes?.get(event.id) !== 'add' || [...changes.values()].includes('remove') ||
      !verifyEvent(structuredClone(event))) return null;
  const prefix = ['seen_name', ...target, field];
  const hints = event.tags.filter(t => t.length === prefix.length + 1 &&
    prefix.every((v, i) => t[i] === v));
  const value = hints[0]?.[prefix.length];
  return hints.length === 1 && value?.trim() ? value : null;
}

it('keeps names with the exact follow and field, without approving a later rename', () => {
  const name = 'AB'.repeat(32);
  const event = signEdit(phone, [initial], [
    ['add', alice], ['seen_name', [...alice, 'display_name', 'Alice']],
    ['add', bob], ['seen_name', [...bob, 'name', name]],
    ['remove', carol], ['seen_name', [...carol, 'name', 'Mallory']],
  ]);
  const events = [initial, readEdit(event)];
  expect([alice, bob, carol].map(t => follows(events, t))).toEqual([true, true, false]);
  expect(observedName(events, event, bob, 'name')).toBe(name);
  expect(observedName(events, event, alice, 'name')).toBeNull();
  expect(observedName(events, event, [...alice.slice(0, 2), 'd'.repeat(64)], 'display_name')).toBeNull();
  expect(observedName(events, event, carol, 'name')).toBeNull();
  const memory = observeContactName(emptyContactMemory(), observedName(events, event, alice, 'display_name'));
  expect(memory.accepted_name).toBe('Alice');
  expect(observeContactName(memory, 'Alex')).toBe(memory);
  expect(pendingContactName(memory, 'Alex')).toBe('Alex');
  expect(approveContactName(memory, 'Alex', 'Sam', 10)).toBe(memory);
  const approved = approveContactName(memory, 'Alex', 'Alex', 11);
  expect(approved.accepted_name).toBe('Alex');
  expect(approved.first_seen_name).toBe('Alice');
});

it('ignores conflicting name hints without dropping a signed follow', () => {
  const event = signEdit(laptop, [drop], [
    ['add', alice], ['seen_name', [...alice, 'name', 'Alice']], ['seen_name', [...alice, 'name', 'Eve']],
  ]);
  const events = [initial, drop, readEdit(event)];
  expect(observedName(events, event, alice, 'name')).toBeNull();
  expect(follows(events, alice)).toBe(true);
});

it('never seeds a name from a discarded, incomplete or concurrently removed follow', () => {
  const event = signEdit(laptop, [other], [
    ['add', alice], ['seen_name', [...alice, 'name', 'Eve']],
  ]);
  const op = readEdit(event);
  for (const history of [[initial, other], [initial, op], [initial, other, op, drop]]) {
    expect(observedName(history, event, alice, 'name')).toBeNull();
  }
  expect(observedName([initial, other, op], event, alice, 'name')).toBe('Eve');
});

// A client with separate, verified public follow evidence checks its own
// account twice. No event in this private list supplies that evidence.
it('keeps rename approval private across stale follows, account switches and key-only follows', () => {
  const profile = { account: getPublicKey(phone), target: alice, current: true };
  type Follow = typeof profile | undefined;
  const matches = (follow: Follow) => follow?.current && follow.account === profile.account &&
    follow.target[0] === 'profile' && JSON.stringify(follow.target) === JSON.stringify(alice);
  const vouch = (preview: Follow, signing: Follow, explicit: boolean) =>
    Boolean(explicit && matches(preview) && matches(signing));
  for (const missing of [undefined, { ...profile, current: false }, { ...profile, target: bob },
    { ...profile, account: getPublicKey(laptop) }, { ...profile, target: [...alice.slice(0, 2), 'd'.repeat(64)] }]) {
    expect(vouch(missing, profile, true)).toBe(false);
    expect(vouch(profile, missing, true)).toBe(false);
  }
  expect(vouch(profile, profile, false)).toBe(false);
  expect(vouch(profile, profile, true)).toBe(true);
});

it('preserves the rest of a batch when devices edit different targets offline', () => {
  for (const events of [[initial, drop, other], [other, drop, initial, initial]]) {
    expect([alice, bob, carol].map(t => follows(events, t))).toEqual([false, true, true]);
  }
});

it('resumes from a verified snapshot with removals and requests history for an old fork', () => {
  const past = [initial, drop];
  const cache: Snapshot = {
    head: drop.opId,
    covered: new Set(past.map(e => e.opId)),
    entries: new Map([alice, bob].map(t => [JSON.stringify(t), latest(past, t)!])),
  };
  const delta = edit(laptop, [drop], ['add', carol], ['remove', bob]);
  expect(follows([initial], alice, cache)).toBe(false);
  for (const target of [alice, bob, carol]) {
    expect(follows([delta], target, cache)).toBe(follows([...past, delta], target));
  }
  expect(follows([other], carol, cache)).toBe('pending');
  expect(follows([other, initial], carol, cache)).toBe(true);
});

it('keeps a concurrent removal through replay until an explicit follow sees both heads', () => {
  const concurrent = edit(laptop, [other], ['add', alice]);
  const history = [initial, drop, other, concurrent];
  expect(follows(history, alice)).toBe(false);
  const merged = edit(phone, [drop, concurrent]);
  expect(follows([merged, ...history, initial], alice)).toBe(false);
  expect(follows([merged, ...history], carol)).toBe(true);
  const again = edit(laptop, [merged], ['add', alice]);
  expect(follows([again, ...history], alice)).toBe('pending');
  expect(follows([again, merged, ...history, drop], alice)).toBe(true);
});

it('rejects a batch that tries to add and remove the same target in either tag order', () => {
  for (const [first, second] of [['add', 'remove'], ['remove', 'add']]) {
    expect(() => edit(phone, [initial], [first, bob], [second, bob])).toThrow(/repeated target/);
  }
});

it('rejects malformed removals before any normalization and allows only merges to be empty', () => {
  const draft = signEdit(phone, [initial], [['remove', alice]]);
  for (const target of [alice.slice(0, 2), ['profile', alice[1].toUpperCase(), alice[2]], [...bob, 'extra']]) {
    const tags = draft.tags.map(t => t[0] === 'remove' ? ['remove', ...target] : t);
    expect(() => readEdit(finalizeEvent({ ...draft, tags }, phone))).toThrow(/invalid target/);
  }
  expect(() => edit(phone, [initial])).toThrow(/empty edit/);
});

it('rejects a late edit by a removed editor without rolling back a saved unfollow', () => {
  const allowed = new Map(editors);
  allowed.delete(getPublicKey(phone));
  const late = signEdit(phone, [drop], [['add', alice], ['seen_name', [...alice, 'name', 'Eve']]]);
  expect(() => readEdit(late, allowed)).toThrow(/unapproved editor/);
  expect(observedName([initial, drop], late, alice, 'name')).toBeNull();
  const wipe = signEdit(phone, [initial], [['remove', alice], ['remove', bob]]);
  expect(() => readEdit(wipe, allowed)).toThrow(/unapproved editor/);
  const unrelated = readEdit(signEdit(laptop, [drop], [['add', carol]]), allowed);
  expect(follows([initial, drop, unrelated], alice)).toBe(false);
});

it('holds editors introduced only by the stolen phone, including a cycle of approvals', () => {
  const extra = generateSecretKey(), sibling = generateSecretKey();
  const x = [...owner, ...enroll(extra, founder[0])];
  const y = [...owner, ...enroll(sibling, x[2])];
  const survivor = editors.get(getPublicKey(laptop))!;
  const all = new Map(editors);
  all.set(getPublicKey(extra), x);
  all.set(getPublicKey(sibling), y);
  // Start only from surviving direct checks. Neither a cycle nor an
  // approval from the removed phone can establish an independent path.
  const approvals = [[founder[0], x[2]], [x[2], y[2]], [y[2], x[2]]];
  function afterLoss(confirmed: string[]) {
    const active = new Set(confirmed);
    for (const id of active) {
      for (const [from, to] of approvals) {
        if (from === id && to !== founder[0]) active.add(to);
      }
    }
    return new Map([...all].filter(([, proof]) => active.has(proof[2])));
  }
  const held = afterLoss([survivor[2]]);
  const wipe = signEdit(extra, [drop], [['remove', bob]], x);
  const restore = signEdit(sibling, [drop], [['add', alice]], y);
  expect(() => readEdit(wipe, held)).toThrow(/unapproved editor/);
  expect(() => readEdit(restore, held)).toThrow(/unapproved editor/);
  expect(readEdit(signEdit(laptop, [drop], [['add', carol]]), held).authorPubkey).toBe(getPublicKey(laptop));
});

it('treats search indexes as hints, never as follows', () => {
  const draft = signEdit(phone, [initial], [['add', alice]]);
  const tagged = finalizeEvent({
    ...draft, tags: [...draft.tags, ['p', carol[1]]],
  }, phone);
  const op = readEdit(tagged);
  expect(op.pubkeys.has(carol[1])).toBe(true);
  expect(follows([initial, op], carol)).toBe(false);
});

it('waits for a missing unfollow even when the visible child edits someone else', () => {
  const unrelated = edit(laptop, [drop], ['add', carol]);
  expect(follows([initial, unrelated], alice)).toBe('pending');
  expect(follows([initial, unrelated, drop], alice)).toBe(false);
});

it('keeps the original list pin even when a second editor signs a fresh history', () => {
  const second = edit(laptop, [], ['add', carol]);
  expect(follows([second], carol)).toBe('pending');
  expect(() => follows([initial, second], carol)).toThrow(/wrong first edit/);
});
