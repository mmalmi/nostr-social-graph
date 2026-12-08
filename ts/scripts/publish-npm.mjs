import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const tsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distNpmDir = join(tsDir, 'dist-npm');
const inventoryPath = join(distNpmDir, 'npm-packages.json');
const registry = 'https://registry.npmjs.org';

const args = new Set(process.argv.slice(2));
for (const arg of args) {
  if (!['--pack', '--dry-run', '--prepared'].includes(arg)) {
    throw new Error(`Unknown argument: ${arg}`);
  }
}

const manifest = JSON.parse(readFileSync(join(tsDir, 'package.json'), 'utf8'));
assert.equal(typeof manifest.name, 'string');
assert.equal(typeof manifest.version, 'string');

async function isPublished(name, version) {
  const url = `${registry}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (res.status === 404) return false;
  if (res.ok) return true;
  throw new Error(`Registry lookup failed (${res.status}) for ${name}@${version}`);
}

function packArchive() {
  rmSync(distNpmDir, { recursive: true, force: true });
  mkdirSync(distNpmDir, { recursive: true });
  execFileSync(
    'pnpm',
    ['pack', '--pack-destination', distNpmDir],
    { cwd: tsDir, stdio: 'inherit' },
  );
  const filename = `${manifest.name}-${manifest.version}.tgz`;
  const archivePath = join(distNpmDir, filename);
  const bytes = readFileSync(archivePath);
  const sha512 = createHash('sha512').update(bytes).digest('hex');
  const inventory = [
    {
      name: manifest.name,
      version: manifest.version,
      filename,
      sha512,
      size: statSync(archivePath).size,
    },
  ];
  writeFileSync(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);
}

if (!args.has('--prepared')) {
  packArchive();
}

const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
assert.deepEqual(
  inventory.map(({ name, version }) => ({ name, version })),
  [{ name: manifest.name, version: manifest.version }],
  'Prepared archive does not match ts/package.json',
);

const entry = inventory[0];
assert.equal(entry.filename, basename(entry.filename));
const archivePath = join(distNpmDir, entry.filename);
const actualSha512 = createHash('sha512').update(readFileSync(archivePath)).digest('hex');
assert.equal(actualSha512, entry.sha512, `${entry.name}: archive sha512 mismatch`);

const packedManifest = JSON.parse(
  execFileSync('tar', ['-xOf', archivePath, 'package/package.json'], { encoding: 'utf8' }),
);
assert.equal(packedManifest.name, manifest.name);
assert.equal(packedManifest.version, manifest.version);

if (args.has('--pack')) {
  console.log(`Packed and verified ${entry.filename} (${entry.size} bytes)`);
  process.exit(0);
}

if (!args.has('--dry-run') && entry.version.includes('-')) {
  throw new Error(`${entry.name}@${entry.version} is a prerelease; this publisher targets latest`);
}

if (await isPublished(entry.name, entry.version)) {
  console.log(`Already published: ${entry.name}@${entry.version}`);
  process.exit(0);
}

const flags = args.has('--dry-run') ? ['--dry-run'] : ['--provenance'];
// OIDC authentication happens during publish; whoami cannot validate it.
execFileSync(
  'npm',
  [
    'publish',
    archivePath,
    '--access',
    'public',
    '--registry',
    registry,
    '--ignore-scripts',
    ...flags,
  ],
  { cwd: tsDir, stdio: 'inherit' },
);
