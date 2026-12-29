import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);

if (process.argv[2] === '--mock-aws') {
  const [service, operation, ...args] = process.argv.slice(3);
  const root = process.env.MOCK_AWS_ROOT;
  assert.ok(root);
  const resolveTarget = (value) => {
    const relative = value.startsWith('s3://organic-ecommerce-frontend/')
      ? path.join('s3', value.slice('s3://organic-ecommerce-frontend/'.length))
      : value;
    const resolved = path.resolve(root, relative);
    assert.ok(resolved.startsWith(`${root}${path.sep}`), `Unexpected mock path: ${value}`);
    return resolved;
  };
  if (service === 's3api' && operation === 'list-objects-v2') {
    console.log(existsSync(path.join(root, 's3', 'latest', 'index.html')) ? '1' : '0');
  } else if (service === 's3api' && operation === 'head-object') {
    assert.ok(existsSync(resolveTarget(`s3://organic-ecommerce-frontend/${args[args.indexOf('--key') + 1]}`)));
  } else if (service === 's3' && operation === 'sync') {
    const source = resolveTarget(args[0]);
    const destination = resolveTarget(args[1]);
    assert.ok(existsSync(source), `Mock source does not exist: ${source}`);
    rmSync(destination, { recursive: true, force: true });
    mkdirSync(path.dirname(destination), { recursive: true });
    cpSync(source, destination, { recursive: true });
    if (process.env.MOCK_SYNC_FAIL_AFTER_COPY === '1') process.exitCode = 1;
  } else if (service === 'cloudfront' && operation === 'create-invalidation') {
    console.log('mock-invalidation');
  } else if (service === 'cloudfront' && operation === 'wait') {
    assert.equal(args[0], 'invalidation-completed');
    assert.equal(args[args.indexOf('--id') + 1], 'mock-invalidation');
    if (process.env.MOCK_WAIT_FAIL === '1') process.exitCode = 1;
  } else {
    throw new Error(`Unexpected mock AWS command: ${service} ${operation}`);
  }
} else {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8').replace(/\r\n/g, '\n');
  const manual = readFileSync('.github/workflows/rollback.yml', 'utf8').replace(/\r\n/g, '\n');
  const isolated = readFileSync('.github/workflows/aws-env-deploy.yml', 'utf8').replace(/\r\n/g, '\n');
  const bash = process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\bin\\bash.exe')
    ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';

  function step(workflow, name) {
    const marker = `      - name: ${name}\n`;
    const section = workflow.split(marker)[1]?.split('\n      - name:')[0];
    assert.ok(section, `Missing workflow step: ${name}`);
    const body = section.split('        run: |\n')[1];
    assert.ok(body, `Missing shell script for: ${name}`);
    const lines = body.split('\n');
    const end = lines.findIndex((line) => line !== '' && !line.startsWith('          '));
    return lines.slice(0, end === -1 ? undefined : end)
      .map((line) => line.startsWith('          ') ? line.slice(10) : line).join('\n');
  }

  function run(root, command, extraEnv = {}) {
    const wrapper = 'node() { if [ "$1" = scripts/aws-release.mjs ]; then if [ "$2" = publish ]; then touch "$MOCK_AWS_ROOT/published"; return 0; fi; touch "$MOCK_AWS_ROOT/downloaded"; return 2; else command node "$@"; fi; }\n'
      + 'aws() { node "$MOCK_AWS_SCRIPT" --mock-aws "$@"; }\n';
    const result = spawnSync(bash, ['-c', wrapper + command], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        MOCK_AWS_ROOT: root,
        MOCK_AWS_SCRIPT: script,
        GITHUB_OUTPUT: path.join(root, 'output'),
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_SHA: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        RUNNER_TEMP: root,
        AWS_BUCKET: 'organic-ecommerce-frontend',
        AWS_DISTRIBUTION: 'E40NQJ7TZ8TY9',
        TARGET: 'development',
        IMMUTABLE_RELEASES_ENABLED: '',
        ...extraEnv,
      },
    });
    if (result.error) throw result.error;
    return result;
  }

  function write(root, relative, contents) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }

  function success(result) {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  }

  test('manual rollback requires compatibility confirmation after numbering is enabled', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      const validate = step(manual, 'Validate release SHA and environment');
      const environment = {
        RELEASE_SHA: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        NUMBERING_READY: 'true',
        NUMBERING_COMPATIBLE: 'false',
      };
      assert.notEqual(run(root, validate, environment).status, 0);
      success(run(root, validate, { ...environment, NUMBERING_COMPATIBLE: 'true' }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('post-deployment failure restores exactly the previous snapshot and waits for invalidation', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      write(root, 's3/latest/index.html', 'old');
      write(root, 's3/latest/old.js', 'old asset');
      write(root, 'dist/makhana-x/browser/index.html', 'new');
      write(root, 'dist/makhana-x/browser/new.js', 'new asset');
      success(run(root, step(ci, 'Back up current deployment')));
      assert.match(readFileSync(path.join(root, 'output'), 'utf8'), /previous_deployment_exists=true/);
      success(run(root, step(ci, 'Deploy latest frontend')));
      assert.equal(readFileSync(path.join(root, 's3/latest/index.html'), 'utf8'), 'new');
      assert.equal(existsSync(path.join(root, 's3/latest/old.js')), false);
      const restore = step(ci, 'Restore previous frontend on failure')
        .replace('${{ steps.backup.outputs.previous_deployment_exists }}', 'true');
      success(run(root, restore));
      assert.equal(readFileSync(path.join(root, 's3/latest/index.html'), 'utf8'), 'old');
      assert.equal(existsSync(path.join(root, 's3/latest/old.js')), true);
      assert.equal(existsSync(path.join(root, 's3/latest/new.js')), false);
      assert.notEqual(run(root, restore, { MOCK_WAIT_FAIL: '1' }).status, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('development uses legacy releases unless immutable releases are explicitly enabled', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      write(root, 'dist/makhana-x/browser/index.html', 'build');
      const save = step(ci, 'Save release');
      success(run(root, save, { IMMUTABLE_RELEASES_ENABLED: '' }));
      assert.equal(readFileSync(path.join(root, 's3/releases', 'a'.repeat(40), 'index.html'), 'utf8'), 'build');
      assert.equal(existsSync(path.join(root, 'published')), false);
      success(run(root, save, { IMMUTABLE_RELEASES_ENABLED: 'true' }));
      assert.equal(existsSync(path.join(root, 'published')), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a failed deployment sync restores the previous snapshot', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      write(root, 's3/latest/index.html', 'old');
      write(root, 'dist/makhana-x/browser/index.html', 'new');
      success(run(root, step(ci, 'Back up current deployment')));
      assert.notEqual(run(root, step(ci, 'Deploy latest frontend'), { MOCK_SYNC_FAIL_AFTER_COPY: '1' }).status, 0);
      assert.equal(readFileSync(path.join(root, 's3/latest/index.html'), 'utf8'), 'new');
      const restore = step(ci, 'Restore previous frontend on failure')
        .replace('${{ steps.backup.outputs.previous_deployment_exists }}', 'true');
      success(run(root, restore));
      assert.equal(readFileSync(path.join(root, 's3/latest/index.html'), 'utf8'), 'old');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('first deployment reports that rollback has no previous snapshot', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      success(run(root, step(ci, 'Back up current deployment')));
      assert.match(readFileSync(path.join(root, 'output'), 'utf8'), /previous_deployment_exists=false/);
      const restore = step(ci, 'Restore previous frontend on failure')
        .replace('${{ steps.backup.outputs.previous_deployment_exists }}', 'false');
      assert.notEqual(run(root, restore).status, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('manual rollback restores a specific release and waits for invalidation', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      const release = 'a'.repeat(40);
      write(root, `s3/releases/${release}/index.html`, 'release');
      write(root, 's3/latest/index.html', 'current');
      const env = { RELEASE_SHA: release };
      success(run(root, step(manual, 'Verify release exists'), env));
      assert.equal(existsSync(path.join(root, 'downloaded')), false);
      success(run(root, step(manual, 'Verify release exists'), { ...env, IMMUTABLE_RELEASES_ENABLED: 'true' }));
      assert.equal(existsSync(path.join(root, 'downloaded')), true);
      success(run(root, step(manual, 'Restore previous frontend'), { ...env, RELEASE_FORMAT: 'legacy' }));
      success(run(root, step(manual, 'Invalidate CloudFront cache'), env));
      assert.equal(readFileSync(path.join(root, 's3/latest/index.html'), 'utf8'), 'release');
      assert.notEqual(run(root, step(manual, 'Invalidate CloudFront cache'), { ...env, MOCK_WAIT_FAIL: '1' }).status, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('manual rollback deploys the verified immutable release directory', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      write(root, 'makhanax-release/index.html', 'verified release');
      write(root, 's3/latest/index.html', 'current');
      success(run(root, step(manual, 'Restore previous frontend'), { RELEASE_FORMAT: 'immutable' }));
      assert.equal(readFileSync(path.join(root, 's3/latest/index.html'), 'utf8'), 'verified release');
      assert.notEqual(run(root, step(manual, 'Restore previous frontend'), { RELEASE_FORMAT: 'unknown' }).status, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('isolated deployments reject shared or invalid environment resources', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      const env = {
        TARGET: 'test',
        TARGET_BRANCH: 'test',
        AWS_BUCKET: 'separate-test-bucket',
        AWS_DISTRIBUTION: 'E12345',
        FRONTEND_URL: 'https://test.example.com',
        AWS_ROLE: 'arn:aws:iam::123456789012:role/test-deploy',
        OTHER_BUCKET: 'separate-production-bucket',
        OTHER_DISTRIBUTION: 'E67890',
      };
      const validate = step(isolated, 'Validate isolated environment');
      success(run(root, validate, env));
      for (const invalid of [
        { AWS_BUCKET: 'organic-ecommerce-frontend' },
        { AWS_DISTRIBUTION: 'E40NQJ7TZ8TY9' },
        { AWS_BUCKET: env.OTHER_BUCKET },
        { AWS_DISTRIBUTION: env.OTHER_DISTRIBUTION },
        { AWS_ROLE: '' },
        { FRONTEND_URL: 'http://example.com' },
        { TARGET_BRANCH: 'prod' },
      ]) {
        assert.notEqual(run(root, validate, { ...env, ...invalid }).status, 0, JSON.stringify(invalid));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('isolated deployment restores its backup after a failed sync', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'makhanax-rollback-'));
    try {
      write(root, 's3/latest/index.html', 'old');
      write(root, 'dist/makhana-x/browser/index.html', 'new');
      success(run(root, step(isolated, 'Back up current deployment')));
      assert.notEqual(run(root, step(isolated, 'Deploy latest frontend'), { MOCK_SYNC_FAIL_AFTER_COPY: '1' }).status, 0);
      const restore = step(isolated, 'Restore previous frontend on failure')
        .replace('${{ steps.backup.outputs.previous_deployment_exists }}', 'true');
      success(run(root, restore));
      assert.equal(readFileSync(path.join(root, 's3/latest/index.html'), 'utf8'), 'old');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
