import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const digest = (data) => createHash('sha256').update(data).digest('hex');
const prefix = (sha) => {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Release SHA must be 40 lowercase hexadecimal characters.');
  return `immutable-releases/${sha}`;
};

function validPath(name) {
  return typeof name === 'string' && name.length > 0 && !name.includes('\\')
    && !name.startsWith('/') && name.split('/').every((part) => part && part !== '.' && part !== '..');
}

function filesIn(directory, relative = '') {
  return readdirSync(path.join(directory, relative), { withFileTypes: true })
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .flatMap((entry) => {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (!validPath(name)) throw new Error(`Invalid release path: ${name}`);
      if (entry.isDirectory()) return filesIn(directory, name);
      if (!entry.isFile()) throw new Error(`Unsupported release entry: ${name}`);
      return [{ path: name, sha256: digest(readFileSync(path.join(directory, ...name.split('/')))) }];
    });
}

function parseManifest(bytes) {
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Invalid release manifest.');
  }
  const names = new Set();
  for (const file of manifest.files) {
    if (!validPath(file.path) || !/^[0-9a-f]{64}$/.test(file.sha256) || names.has(file.path)) {
      throw new Error('Invalid release manifest entry.');
    }
    names.add(file.path);
  }
  if (!names.has('index.html')) throw new Error('Release manifest has no index.html.');
  return manifest;
}

function writeOnce(store, key, bytes) {
  if (store.putIfAbsent(key, bytes)) return;
  const existing = store.get(key);
  if (!existing || !existing.equals(bytes)) throw new Error(`Existing release object differs: ${key}`);
}

export function publishRelease(store, sha, directory) {
  const base = prefix(sha);
  const files = filesIn(directory);
  const manifest = Buffer.from(`${JSON.stringify({ version: 1, files })}\n`);
  parseManifest(manifest);
  writeOnce(store, `${base}/manifest.json`, manifest);
  for (const file of files) {
    const bytes = readFileSync(path.join(directory, ...file.path.split('/')));
    if (digest(bytes) !== file.sha256) throw new Error(`Build changed during upload: ${file.path}`);
    writeOnce(store, `${base}/objects/${file.path}`, bytes);
  }
  writeOnce(store, `${base}/complete`, Buffer.from(`${digest(manifest)}\n`));
}

export function downloadRelease(store, sha, destination) {
  const base = prefix(sha);
  const manifestBytes = store.get(`${base}/manifest.json`);
  if (manifestBytes === null) return false;
  const manifest = parseManifest(manifestBytes);
  const complete = store.get(`${base}/complete`);
  if (!complete || complete.toString('utf8') !== `${digest(manifestBytes)}\n`) {
    throw new Error('Release is incomplete or its manifest does not match.');
  }
  if (readdirSync(destination).length !== 0) throw new Error('Release download directory must be empty.');
  for (const file of manifest.files) {
    const bytes = store.get(`${base}/objects/${file.path}`);
    if (!bytes || digest(bytes) !== file.sha256) throw new Error(`Missing or corrupt release object: ${file.path}`);
    const target = path.join(destination, ...file.path.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: 'wx' });
  }
  return true;
}

export function awsStore(bucket, execute = spawnSync) {
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('Invalid S3 bucket name.');
  function run(args) {
    const result = execute('aws', ['s3api', ...args, '--no-cli-pager'], { encoding: 'utf8' });
    if (result.error) throw result.error;
    return result;
  }
  function temporaryFile(action) {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'makhanax-s3-'));
    try {
      return action(path.join(directory, 'object'));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  return {
    putIfAbsent(key, bytes) {
      return temporaryFile((file) => {
        writeFileSync(file, bytes);
        const result = run(['put-object', '--bucket', bucket, '--key', key, '--body', file, '--if-none-match', '*']);
        if (result.status === 0) return true;
        if (/\(PreconditionFailed\)/.test(result.stderr)) return false;
        throw new Error(`S3 conditional upload failed: ${result.stderr}`);
      });
    },
    get(key) {
      return temporaryFile((file) => {
        const result = run(['get-object', '--bucket', bucket, '--key', key, file]);
        if (result.status === 0) return readFileSync(file);
        if (/\(NoSuchKey\)/.test(result.stderr)) return null;
        throw new Error(`S3 download failed: ${result.stderr}`);
      });
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, bucket, sha, directory] = process.argv.slice(2);
  if (!['publish', 'download'].includes(command) || !bucket || !sha || !directory || process.argv.length !== 6) {
    throw new Error('Usage: node scripts/aws-release.mjs <publish|download> <bucket> <sha> <directory>');
  }
  const store = awsStore(bucket);
  if (command === 'publish') publishRelease(store, sha, directory);
  else if (!downloadRelease(store, sha, directory)) {
    console.log('No immutable release found; legacy release must be restored separately.');
    process.exitCode = 2;
  }
}
