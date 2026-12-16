import { randomBytes } from 'node:crypto';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools';
import { expect, it } from 'vitest';
import { buildFactOpDraft, fact, parseFactOpEvent, type FactOp } from '../src/factEvents';
import { genesisDraft, Group } from '../src/groups';

it('allows a private roster to include its own editor without a shared read key', () => {
  const signer = generateSecretKey();
  const editor = getPublicKey(signer);
  const followed = [getPublicKey(generateSecretKey()), getPublicKey(generateSecretKey())];
  const members = [editor, ...followed];
  const first = finalizeEvent(genesisDraft({ members, admins: [editor] }, 1), signer);
  const group = new Group(first, first.id);
  expect(group.current.epoch).toBeUndefined();
  expect(group.current.admins).toEqual([editor]);
  expect(group.current.members).toContain(editor);
  expect(new Set(group.current.members.filter(k => k !== editor))).toEqual(new Set(followed));
});

// Example of the proposed merge rule only. The caller has already checked
// ownership and the two editor enrollments. Their proof IDs are placeholders.
const subject = 'list:' + 'a'.repeat(64);
const owner = ['6b7f5df4-1d2d-43a7-9b87-873e41a2d99a', 'b'.repeat(64)];
const phone = generateSecretKey(), laptop = generateSecretKey();
const alice = ['profile', 'af2fa79d-dad8-4394-90ca-8b2f48fa26d1', 'c'.repeat(64)];
const bob = ['key', getPublicKey(generateSecretKey())];
const carol = ['key', getPublicKey(generateSecretKey())];

function edit(key: Uint8Array, parents: FactOp[], ...changes: [string, string[]][]) {
  const proofs = key === phone ? ['1'.repeat(64), '2'.repeat(64)] : ['3'.repeat(64), '4'.repeat(64)];
  const draft = buildFactOpDraft(subject, [
    fact('type', ['list_change']), fact('schema', ['1']), fact('issuer', [...owner, ...proofs]),
    fact('client_nonce', [randomBytes(16).toString('hex')]),
    ...changes.map(([op, target]) => fact(op, target)),
  ], { prev: parents.map(p => p.opId) });
  const event = finalizeEvent({ ...draft, created_at: 42 }, key);
  expect(verifyEvent(structuredClone(event))).toBe(true);
  return parseFactOpEvent(event);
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
  const cached = cache?.entries.get(JSON.stringify(target));
  const choices = new Map(cached);
  const superseded = new Set<string>();
  for (const e of byId.values()) {
    if (cache?.covered.has(e.opId)) continue;
    const row = e.facts.find(f => ['add', 'remove'].includes(f.predicate) &&
      JSON.stringify(f.values) === JSON.stringify(target));
    if (!row) continue;
    choices.set(e.opId, row.predicate);
    const pending = new Set(e.prev);
    for (const id of pending) {
      if (id === cache?.head) {
        cached?.forEach((_, change) => superseded.add(change));
        continue;
      }
      const parent = byId.get(id);
      if (!parent) return undefined;
      superseded.add(id);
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
  const merged = edit(phone, [drop, concurrent], ['remove', carol]);
  expect(follows([merged, ...history, initial], alice)).toBe(false);
  const again = edit(laptop, [merged], ['add', alice]);
  expect(follows([again, ...history], alice)).toBe('pending');
  expect(follows([again, merged, ...history, drop], alice)).toBe(true);
});
