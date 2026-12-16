// Memory experiment for guides/attested-identity-graph.md. Synthetic rows only.
// Run in a fresh process with node --expose-gc scripts/measure-identity-index.mjs
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'

const hex = () => randomBytes(32).toString('hex')
function heap() {
  global.gc()
  return process.memoryUsage().heapUsed
}

function populate() {
  const profiles = new Map(), byKey = new Map(), claims = new Map()
  const issuers = []
  for (let i = 0; i < 2_000; i++) {
    const genesis = hex()
    const adds = new Map()
    for (let j = 0; j < 5; j++) {
      const row = {
        genesis, key: hex(), add: j ? hex() : genesis, approval: j ? genesis : null,
        acceptance: hex(), purpose: 'app', rights: j ? ['attest'] : ['admin', 'attest'],
        status: 'active',
      }
      adds.set(row.add, row)
      byKey.set(row.key, [row])
      issuers.push(row)
    }
    profiles.set(genesis, { uuid: randomUUID(), generation: 1, heads: [issuers.at(-1).add], adds })
  }

  let i = 0
  for (const subject of profiles.keys()) {
    const names = []
    for (let j = 0; j < 10; j++) {
      const issuer = issuers[(i++ + 43) % issuers.length]
      names.push({
        id: hex(), subject, attribute: 'name', value: 'Name ' + i,
        signer: issuer.key, issuer: issuer.genesis, add: issuer.add,
        acceptance: issuer.acceptance, status: 'active',
      })
    }
    claims.set(subject, new Map([['name', names]]))
  }
  return { profiles, byKey, claims }
}

assert(global.gc, 'Use node --expose-gc')
const before = heap()
const { profiles, byKey, claims } = populate()
const bytes = heap() - before
let count = 0
for (const attrs of claims.values()) {
  for (const claim of attrs.get('name')) {
    const issuer = profiles.get(claim.issuer).adds.get(claim.add)
    assert.equal(byKey.get(claim.signer)[0], issuer)
    assert.equal(issuer.acceptance, claim.acceptance)
    count++
  }
}
console.log(process.version, profiles.size, 'profiles,', byKey.size, 'keys,',
  count, 'claims,', (bytes / 2 ** 20).toFixed(2), 'MiB additional JS heap')
