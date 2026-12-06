import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), '..', '..');
const defaultTreeName = 'graph';
const distDir = path.join(repoRoot, 'ts', 'examples', 'dist');
const treeLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function parseArgs(argv) {
  const args = [...argv].filter((arg, index) => !(arg === '--' && index === 0));
  let tree = defaultTreeName;
  let dryRun = false;

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '-h' || arg === '--help') {
      return { help: true };
    }
    if (arg === '--') {
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--tree') {
      const value = args.shift();
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --tree');
      }
      tree = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!treeLabel.test(tree)) {
    throw new Error(`Invalid Hashtree tree label: ${tree}`);
  }

  return { help: false, dryRun, tree };
}

export function resolveNativeReleaseGate(env = process.env, { dryRun = false } = {}) {
  const gate = env.IRIS_NATIVE_RELEASE_GATE;
  if (gate) {
    assert.ok(
      path.isAbsolute(gate) && statSync(gate, { throwIfNoEntry: false })?.isFile(),
      'Set IRIS_NATIVE_RELEASE_GATE to the installed Iris Apps native release runner',
    );
    return gate;
  }
  if (dryRun) {
    return '$IRIS_NATIVE_RELEASE_GATE';
  }
  throw new Error('Set IRIS_NATIVE_RELEASE_GATE to the installed Iris Apps native release runner');
}

export function createReleasePlan(options, env = process.env) {
  const gate = resolveNativeReleaseGate(env, { dryRun: options.dryRun });
  const htree = env.HTREE_BIN || 'htree';

  return {
    tree: options.tree,
    distDir,
    steps: [
      {
        id: 'test',
        label: 'Run unit tests',
        command: ['pnpm', '--filter', 'nostr-social-graph', 'exec', 'vitest', 'run'],
        cwd: repoRoot,
      },
      {
        id: 'build',
        label: 'Build Social Graph web app',
        command: ['pnpm', 'run', 'examples'],
        cwd: repoRoot,
        env: { VITE_BASE_PATH: '/' },
      },
      {
        id: 'publish',
        label: 'Verify and promote Social Graph through native Iris Drive',
        command: [
          process.execPath,
          gate,
          '--dist',
          distDir,
          '--tree',
          options.tree,
          '--htree',
          htree,
        ],
        cwd: repoRoot,
      },
    ],
  };
}

export function usage() {
  return `Usage: pnpm run release:hashtree [--tree <name>] [--dry-run]

Run tests, build ts/examples/dist, stage it on Hashtree, verify the staged build
through a fresh Iris Drive profile, and promote the verified CID to the live tree.

Options:
  --tree <name>  Hashtree mutable tree name (default: ${defaultTreeName})
  --dry-run      Print planned release steps without executing them

Environment:
  IRIS_NATIVE_RELEASE_GATE  Absolute path to iris-apps/scripts/native-release-gate.mjs
  IRIS_DRIVE_BIN            Installed idrive binary used for native verification
  HTREE_BIN                 Installed htree CLI binary (default: htree)
`;
}

function defaultRunner(step) {
  const result = spawnSync(step.command[0], step.command.slice(1), {
    cwd: step.cwd,
    env: step.env ? { ...process.env, ...step.env } : process.env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${step.label} failed with exit code ${result.status ?? 1}`);
  }
}

export function runRelease(options, env = process.env, runner = defaultRunner) {
  const plan = createReleasePlan(options, env);
  if (options.dryRun) {
    return plan;
  }

  for (const step of plan.steps) {
    if (step.id === 'publish') {
      assert.ok(
        statSync(path.join(distDir, 'index.html'), { throwIfNoEntry: false })?.isFile(),
        'Built examples output must contain index.html',
      );
      copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(distDir, 'LICENSE'));
    }
    runner(step);
  }

  return plan;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const plan = runRelease(options);
  if (options.dryRun) {
    console.log(usage());
    for (const step of plan.steps) {
      console.log(`${step.id}: ${step.command.join(' ')} (cwd: ${step.cwd})`);
    }
  }
}

if (
  import.meta.main ??
  (process.argv[1] &&
    existsSync(process.argv[1]) &&
    import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
