import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { awsStore, downloadRelease, publishRelease } from './aws-release.mjs';

const sha = 'a'.repeat(40);
const base = `immutable-releases/${sha}`;

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-release-'));
  const build = path.join(root, 'build');
  const output = path.join(root, 'output');
  mkdirSync(path.join(build, 'assets'), { recursive: true });
  mkdirSync(output);
  writeFileSync(path.join(build, 'index.html'), 'index');
  writeFileSync(path.join(build, 'assets', 'app.js'), 'javascript');
  const objects = new Map();
  const store = {
    putIfAbsent(key, data) {
      if (objects.has(key)) return false;
      objects.set(key, Buffer.from(data));
      return true;
    },
    get(key) {
      return objects.get(key) ?? null;
    },
  };
  return { root, build, output, objects, store };
}

test('release retries preserve identical objects and restore only manifest entries', () => {
  const { root, build, output, objects, store } = fixture();
  try {
    publishRelease(store, sha, build);
    publishRelease(store, sha, build);
    objects.set(`${base}/objects/unlisted.js`, Buffer.from('not part of release'));
    assert.equal(downloadRelease(store, sha, output), true);
    assert.equal(readFileSync(path.join(output, 'index.html'), 'utf8'), 'index');
    assert.equal(readFileSync(path.join(output, 'assets', 'app.js'), 'utf8'), 'javascript');
    assert.throws(() => readFileSync(path.join(output, 'unlisted.js')), /ENOENT/);
    writeFileSync(path.join(build, 'index.html'), 'changed');
    assert.throws(() => publishRelease(store, sha, build), /differs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an interrupted upload can resume but incomplete or corrupt releases cannot be restored', () => {
  const { root, build, output, objects, store } = fixture();
  try {
    let interrupted = false;
    const failing = {
      ...store,
      putIfAbsent(key, data) {
        if (!interrupted && key.endsWith('/objects/index.html')) {
          interrupted = true;
          throw new Error('injected upload failure');
        }
        return store.putIfAbsent(key, data);
      },
    };
    assert.throws(() => publishRelease(failing, sha, build), /injected/);
    assert.throws(() => downloadRelease(store, sha, output), /incomplete/);
    publishRelease(store, sha, build);
    objects.set(`${base}/objects/index.html`, Buffer.from('corrupt'));
    assert.throws(() => downloadRelease(store, sha, output), /corrupt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing immutable release is distinguished from inaccessible or incomplete release', () => {
  const { root, output, store } = fixture();
  try {
    assert.equal(downloadRelease(store, sha, output), false);
    assert.throws(() => downloadRelease({ get() { throw new Error('access denied'); } }, sha, output), /access denied/);
    assert.throws(() => downloadRelease(store, '../invalid', output), /Release SHA/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S3 adapter uses conditional writes and only treats missing objects and preconditions specially', () => {
  const objects = new Map();
  const calls = [];
  const store = awsStore('example-bucket', (command, args) => {
    calls.push([command, ...args]);
    const key = args[args.indexOf('--key') + 1];
    if (args[1] === 'put-object') {
      assert.equal(args[args.indexOf('--if-none-match') + 1], '*');
      if (objects.has(key)) return { status: 1, stderr: 'An error occurred (PreconditionFailed)' };
      objects.set(key, readFileSync(args[args.indexOf('--body') + 1]));
      return { status: 0 };
    }
    if (key === 'denied') return { status: 1, stderr: 'An error occurred (AccessDenied)' };
    if (!objects.has(key)) return { status: 1, stderr: 'An error occurred (NoSuchKey)' };
    writeFileSync(args[args.length - 2], objects.get(key));
    return { status: 0 };
  });
  assert.equal(store.putIfAbsent('key', Buffer.from('value')), true);
  assert.equal(store.putIfAbsent('key', Buffer.from('different')), false);
  assert.equal(store.get('key').toString(), 'value');
  assert.equal(store.get('missing'), null);
  assert.throws(() => store.get('denied'), /AccessDenied/);
  assert.ok(calls.every((call) => call[0] === 'aws' && call.at(-1) === '--no-cli-pager'));
});
