import { readFileSync } from 'node:fs';
import { finalizeEvent, generateSecretKey, verifyEvent, type Event } from 'nostr-tools';
import { describe, expect, it } from 'vitest';
import { fact, parseFactOpEvent } from '../src/factEvents';
import { SocialGraph } from '../src/SocialGraph';
import {
  parseIdentityKeyAcceptanceEvent,
  parseIdentityRosterOpEvent,
  projectIdentityRoster,
} from '../src/identityGraph';

// Check the signed examples against the existing wire format. The draft's
// stricter fork and trust policies are not part of the generic projector.
const events: Record<string, Event> = JSON.parse(readFileSync(
  new URL('../../testdata/identity-continuity-v1.json', import.meta.url), 'utf8',
));
const { alicePhone, addLaptop, acceptLaptop, checkPhone, retirePhone, bea, beaAccept,
  name, dispute, invalidWithdrawal, withdrawal, replacement, samePerson } = events;
const aliceId = parseFactOpEvent(alicePhone).subject;
const beaId = parseFactOpEvent(bea).subject;

describe('identity continuity draft vectors', () => {
  it('keeps a legacy follow on the original key across retirement and introduction', async () => {
    const list = finalizeEvent({
      kind: 3, created_at: 1, content: '', tags: [['p', alicePhone.pubkey]],
    }, generateSecretKey());
    const graph = new SocialGraph(list.pubkey);
    graph.handleEvent(list);
    const before = await graph.toBinary();
    expect(graph.handleEvent(Object.values(events), true)).toBe(false);
    expect(graph.getFollowedByUser(list.pubkey)).toEqual(new Set([alicePhone.pubkey]));
    expect(graph.getFollowDistance(alicePhone.pubkey)).toBe(1);
    for (const other of [acceptLaptop.pubkey, replacement.pubkey, aliceId]) {
      expect(graph.getFollowDistance(other)).toBeGreaterThan(1);
    }
    expect(await graph.toBinary()).toEqual(before);
  });

  it('verifies every signature, including the unauthorized withdrawal', () => {
    for (const [label, event] of Object.entries(events)) {
      expect(verifyEvent(event), label).toBe(true);
      expect(parseFactOpEvent(event).authorPubkey, label).toBe(event.pubkey);
    }
  });

  it('binds each acceptance to its enrollment and retires the founding phone', () => {
    for (const [add, acceptance] of [[addLaptop, acceptLaptop], [bea, beaAccept]]) {
      const { identity, op } = parseIdentityRosterOpEvent(add).content;
      expect(op).toMatchObject({ op: 'add_key', key: { pubkey: acceptance.pubkey } });
      expect(parseIdentityKeyAcceptanceEvent(acceptance).content).toMatchObject({
        identity, keyPubkey: acceptance.pubkey, rosterOpId: add.id, purposes: ['app'],
      });
    }
    expect(checkPhone.pubkey).toBe(acceptLaptop.pubkey);
    expect(parseFactOpEvent(checkPhone).facts).toContainEqual(fact('attribute', ['device', alicePhone.id]));
    const roster = projectIdentityRoster(aliceId, [retirePhone, addLaptop, alicePhone].map(parseIdentityRosterOpEvent));
    expect(roster.acceptedOpIds).toEqual([alicePhone.id, addLaptop.id, retirePhone.id]);
    expect(Object.keys(roster.activeKeys)).toEqual([acceptLaptop.pubkey]);
  });

  it('distinguishes a dispute and a foreign replacement from the author’s withdrawal', () => {
    expect(parseFactOpEvent(dispute).dispute).toEqual([name.id]);
    for (const event of [invalidWithdrawal, withdrawal]) {
      const target = parseFactOpEvent(event);
      expect(target.subject).toBe(aliceId);
      expect(target.facts).toContainEqual(fact('subject_genesis', [alicePhone.id]));
      expect(target.replace).toEqual([name.id]);
    }
    expect(invalidWithdrawal.pubkey).not.toBe(name.pubkey);
    expect(withdrawal.pubkey).toBe(name.pubkey);
  });

  it('binds Bea’s introduction to two distinct profile histories', () => {
    expect(parseFactOpEvent(bea).facts).toContainEqual(fact('key_capability', ['attest']));
    for (const [claim, profile] of [[name, alicePhone], [samePerson, replacement]]) {
      const op = parseFactOpEvent(claim);
      expect(op.authorPubkey).toBe(beaAccept.pubkey);
      expect(op.subject).toBe(parseFactOpEvent(profile).subject);
      expect(op.facts).toContainEqual(fact('issuer', [beaId, bea.id, bea.id, beaAccept.id]));
      expect(op.facts).toContainEqual(fact('subject_genesis', [profile.id]));
    }
    const introduction = parseFactOpEvent(samePerson);
    expect(introduction.subject).not.toBe(aliceId);
    expect(introduction.facts).toContainEqual(fact('attribute', ['same_person', aliceId, alicePhone.id]));
  });
});
