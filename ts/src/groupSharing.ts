import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { createWrap } from 'nostr-tools/nip59';
import { type Event, type EventTemplate, getEventHash, verifyEvent } from 'nostr-tools/pure';

import { FACT_OP_KIND } from './factEvents.js';
import type { Group } from './groups.js';

const utf8 = new TextEncoder();

/** Only signer methods available to NIP-07 / NIP-46 clients are needed. */
export interface GroupSigner {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<Event>;
  nip44: {
    encrypt(pubkey: string, plaintext: string): Promise<string>;
    decrypt(pubkey: string, ciphertext: string): Promise<string>;
  };
}

/** A group read key. Keep it private. Possession does not authenticate a publisher. */
export class EpochKey {
  readonly #bytes: Uint8Array<ArrayBuffer>;

  constructor(bytes: Uint8Array = randomBytes(32)) {
    if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error('Invalid epoch key');
    this.#bytes = new Uint8Array(bytes);
  }

  get id(): string {
    return bytesToHex(sha256(this.#bytes));
  }

  exportBytes(): Uint8Array {
    return this.#bytes.slice();
  }

  async #crypt(group: Group, resource: string, data: Uint8Array, mode: 'encrypt' | 'decrypt') {
    const head = group.current;
    if (head.epoch !== this.id) throw new Error('Wrong group epoch');
    if (typeof resource !== 'string' || !/^[\x21-\x7e]+$/.test(resource)) throw new Error('Invalid resource');
    const additionalData = utf8.encode(JSON.stringify(['nostr-groups/v1', group.id, head.id, resource]));
    const input = new Uint8Array(data);
    const iv = mode === 'encrypt' ? randomBytes(12) : input.subarray(0, 12);
    const key = await crypto.subtle.importKey('raw', this.#bytes, 'AES-GCM', false, [mode]);
    const algorithm = { name: 'AES-GCM', iv, additionalData };
    const result =
      mode === 'encrypt'
        ? await crypto.subtle.encrypt(algorithm, key, input)
        : await crypto.subtle.decrypt(algorithm, key, input.subarray(12));
    if (group.current.id !== head.id) throw new Error('Group changed during encryption');
    if (mode === 'decrypt') return new Uint8Array(result);
    const output = new Uint8Array(12 + result.byteLength);
    output.set(iv);
    output.set(new Uint8Array(result), 12);
    return output;
  }

  /** Resource should include the application, publisher and object identifier. */
  seal(group: Group, resource: string, plaintext: Uint8Array) {
    return this.#crypt(group, resource, plaintext, 'encrypt');
  }

  open(group: Group, resource: string, ciphertext: Uint8Array) {
    return this.#crypt(group, resource, ciphertext, 'decrypt');
  }
}

function verified(input: Event, kind: number): Event {
  const event = structuredClone(input);
  if (
    event.kind !== kind ||
    !Number.isSafeInteger(event.created_at) ||
    event.created_at < 0 ||
    !verifyEvent(event)
  )
    throw new Error('Invalid signed group delivery');
  return event;
}

function deliveryTags(recipient: string, genesis: string) {
  return [
    ['i', genesis, 'subject'],
    ['type', 'group_delivery_v1'],
    ['p', recipient],
  ];
}

/** Send a signed revision privately. Only the current head can carry a key. */
export async function wrapDelivery(
  group: Group,
  signer: GroupSigner,
  recipient: string,
  key?: EpochKey,
  revision?: string,
): Promise<Event> {
  const sender = await signer.getPublicKey();
  const head = group.current;
  if (!head.admins.includes(sender) || !head.members.includes(recipient))
    throw new Error('Unauthorized group delivery');
  const event = group.event(revision ?? head.id);
  if (key && (event.id !== head.id || key.id !== head.epoch)) throw new Error('Wrong group epoch');

  const rumor = {
    kind: FACT_OP_KIND,
    pubkey: sender,
    created_at: Math.floor(Date.now() / 1000),
    tags: deliveryTags(recipient, group.id),
    content: JSON.stringify({ event, key: key ? bytesToHex(key.exportBytes()) : null }),
  };
  const plaintext = JSON.stringify({ ...rumor, id: getEventHash(rumor) });
  if (utf8.encode(plaintext).length > 40000) throw new Error('Group delivery too large');
  const content = await signer.nip44.encrypt(recipient, plaintext);
  if (group.current.id !== head.id) throw new Error('Group changed during delivery');
  const seal = verified(
    await signer.signEvent({
      kind: 13,
      tags: [],
      content,
      created_at: rumor.created_at - (crypto.getRandomValues(new Uint32Array(1))[0] % 172800),
    }),
    13,
  );
  if (seal.pubkey !== sender || seal.tags.length || seal.content !== content || group.current.id !== head.id)
    throw new Error('Group or signer changed during delivery');
  return createWrap(seal, recipient);
}

/** Authenticate both envelopes. Apply the enclosed signed revision to a pinned history separately. */
export async function openDelivery(signer: GroupSigner, input: Event) {
  const recipient = await signer.getPublicKey();
  if (input.content.length > 100000) throw new Error('Group delivery too large');
  const wrap = verified(input, 1059);
  if (JSON.stringify(wrap.tags) !== JSON.stringify([['p', recipient]])) throw new Error('Wrong recipient');
  const seal = verified(JSON.parse(await signer.nip44.decrypt(wrap.pubkey, wrap.content)), 13);
  if (seal.tags.length || seal.content.length > 100000) throw new Error('Invalid seal');
  const rumor = JSON.parse(await signer.nip44.decrypt(seal.pubkey, seal.content));
  const genesis: string = rumor.tags[0][1];
  if (
    !Number.isSafeInteger(rumor.created_at) ||
    rumor.created_at < 0 ||
    rumor.kind !== FACT_OP_KIND ||
    rumor.pubkey !== seal.pubkey ||
    rumor.id !== getEventHash(rumor) ||
    !/^[0-9a-f]{64}$/.test(genesis) ||
    JSON.stringify(rumor.tags) !== JSON.stringify(deliveryTags(recipient, genesis))
  )
    throw new Error('Invalid group rumor');
  const payload = JSON.parse(rumor.content);
  const event = verified(payload.event, FACT_OP_KIND);
  const revision = event.id;
  const key = payload.key == null ? undefined : new EpochKey(hexToBytes(payload.key));
  return {
    genesis,
    event,
    sender: seal.pubkey,
    /** Never accept a key from a replay, a fork, a removed member or an unrelated group. */
    keyFor(group: Group): EpochKey {
      const head = group.current;
      if (
        !key ||
        group.id !== genesis ||
        head.id !== revision ||
        key.id !== head.epoch ||
        !head.admins.includes(seal.pubkey) ||
        !head.members.includes(recipient)
      )
        throw new Error('Invalid group grant');
      return key;
    },
  };
}
