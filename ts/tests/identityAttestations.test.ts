import { readFileSync } from 'node:fs';
import { finalizeEvent, generateSecretKey, type Event } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import {
  buildIdentityAttestationDraft,
  parseIdentityAttestation,
  projectIdentityAttestations,
  type IdentityStatement,
} from '../src/identityAttestations';

const fixture: Record<string, Event> = JSON.parse(
  readFileSync(new URL('../../testdata/identity-continuity-v1.json', import.meta.url), 'utf8'),
);
const { name, dispute, withdrawal, invalidWithdrawal, checkPhone, alicePhone, samePerson, bea } = fixture;
const profile = {
  id: alicePhone.tags.find((t) => t[0] === 'i' && t[2] === 'subject')![1],
  genesis: alicePhone.id,
};
const key = generateSecretKey();
const sign = (statement: IdentityStatement) =>
  finalizeEvent(buildIdentityAttestationDraft(profile, statement, 1), key);

describe('signed identity statements', () => {
  it('keeps individual signers and claimed issuers distinct in the shared vectors', () => {
    const { claims, pending, invalidLinks } = projectIdentityAttestations(profile, [
      withdrawal,
      invalidWithdrawal,
      dispute,
      checkPhone,
      name,
      dispute,
    ]);
    expect(pending).toEqual([]);
    expect(invalidLinks.map((e) => e.id)).toEqual([invalidWithdrawal.id]);
    expect(claims).toHaveLength(2);
    expect(claims.find((c) => c.event.id === name.id)).toMatchObject({
      issuer: { genesis: bea.id },
      withdrawn: true,
      disputes: [{ event: { id: dispute.id } }],
    });
    expect(parseIdentityAttestation(samePerson)?.statement).toMatchObject({
      attribute: ['same_person', profile.id, profile.genesis],
    });
    expect(projectIdentityAttestations(profile, [invalidWithdrawal, name]).claims[0].withdrawn).toBe(false);
  });

  it('preserves early links, keeps a dispute visible and scopes withdrawals to one assertion', () => {
    const report = () => sign({ op: 'assert', attribute: ['not_device', profile.genesis] });
    const first = report(),
      second = report();
    const undo = sign({ op: 'withdraw', target: first.id });
    const flag = sign({ op: 'dispute', target: first.id });
    const { pending } = projectIdentityAttestations(profile, [undo, flag]);
    expect(pending).toHaveLength(2);
    const { claims } = projectIdentityAttestations(profile, [...pending, first, second, first]);
    expect(claims.map((c) => c.withdrawn)).toEqual([true, false]);
    expect(claims[0].disputes[0].event.id).toBe(flag.id);
    expect(claims[0].attribute).toEqual(['not_device', profile.genesis]);
    expect(() => projectIdentityAttestations({ ...profile, genesis: bea.id }, [first])).toThrow();
    expect(() => projectIdentityAttestations({ ...profile, id: crypto.randomUUID() }, [first])).toThrow();
  });

  it('checks original signed tags before normalization, including optional indexes', () => {
    const event = sign({ op: 'assert', attribute: ['member_of', profile.id, bea.id] });
    const add = (...tags: string[][]) => finalizeEvent({ ...event, tags: [...event.tags, ...tags] }, key);
    expect(parseIdentityAttestation(add(['p', bea.pubkey], ['i', 'org']))?.statement).toMatchObject({
      attribute: ['member_of', profile.id, bea.id],
    });
    for (const tag of [
      ['attribute', 'name', 'B'],
      ['i', profile.id, 'subject'],
      ['schema', '1'],
      ['issuer', profile.id],
      ['e', name.id, '', 'replace'],
      ['extra'],
      ['p', 'xyz'],
    ]) {
      expect(() => parseIdentityAttestation(add(tag))).toThrow();
    }
    const signed = sign({ op: 'assert', attribute: ['name', 'Alice'] });
    signed.tags[0][1] = crypto.randomUUID();
    expect(() => parseIdentityAttestation(signed)).toThrow();
    expect(() => sign({ op: 'assert', attribute: ['name', '  '] })).toThrow();
    expect(() => sign({ op: 'assert', attribute: ['device', 'A'.repeat(64)] })).toThrow();
    expect(() => sign({ op: 'withdraw', target: 'x' })).toThrow();
    const future = finalizeEvent(
      { ...event, tags: event.tags.map((t) => (t[0] === 'schema' ? ['schema', '2'] : t)) },
      key,
    );
    expect(parseIdentityAttestation(future)).toBeUndefined();
  });
});
