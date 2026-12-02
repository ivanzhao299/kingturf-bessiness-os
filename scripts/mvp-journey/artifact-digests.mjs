import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

function filesUnder(root) {
  const files = [];
  for (const entry of readdirSync(root).sort()) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) files.push(...filesUnder(path));
    else files.push(path);
  }
  return files;
}

function digest(root, files) {
  const hash = createHash('sha256');
  for (const path of files.sort()) {
    hash.update(relative(root, path));
    hash.update('\0');
    hash.update(readFileSync(path));
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

export function computeArtifactDigests(root = process.cwd()) {
  const apiRoots = [
    'apps/api/src',
    'packages/config/src',
    'packages/types/src',
    'packages/domain/src',
    'packages/database/src',
    'packages/database/migrations',
  ];
  const commonFiles = ['pnpm-lock.yaml', 'package.json'];
  const apiFiles = [
    ...apiRoots.flatMap((path) => filesUnder(join(root, path))),
    ...commonFiles.map((path) => join(root, path)),
  ];
  const webFiles = [
    ...filesUnder(join(root, 'apps/web/dist')),
    ...commonFiles.map((path) => join(root, path)),
  ];
  return {
    apiDigest: digest(root, apiFiles),
    webDigest: digest(root, webFiles),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.stdout.write(`${JSON.stringify(computeArtifactDigests())}\n`);
