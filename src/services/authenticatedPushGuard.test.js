const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createAuthenticatedPushGuard } = require('./authenticatedPushGuard');

test('guard survives process death and blocks subsequent independent processes', {
  skip: process.platform === 'win32' ? 'directory fsync requires Linux validation' : false,
}, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dxsun-guard-test-'));
  const filename = path.join(directory, 'pending');
  const modulePath = require.resolve('./authenticatedPushGuard');
  const script = `
    const guard = require(process.argv[1]).createAuthenticatedPushGuard(process.argv[2]);
    guard.acquire({ installationId: '00000000-0000-4000-8000-000000000001', metadataRevision: '42' })
      .then(() => { console.log('acquired'); setInterval(() => {}, 1000); })
      .catch(() => { console.log('blocked'); process.exitCode = 2; });
  `;
  const child = spawn(process.execPath, ['-e', script, modulePath, filename], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const [chunk] = await once(child.stdout, 'data');
    assert.match(chunk.toString(), /acquired/);
    assert.deepEqual(JSON.parse(await fs.readFile(filename, 'utf8')), {
      version: 1,
      installationId: '00000000-0000-4000-8000-000000000001',
      metadataRevision: '42',
    });
    const concurrent = spawnSync(process.execPath, ['-e', script, modulePath, filename], { encoding: 'utf8' });
    assert.equal(concurrent.status, 2);
    assert.match(concurrent.stdout, /blocked/);
    child.kill('SIGKILL');
    await once(child, 'exit');
    const later = spawnSync(process.execPath, ['-e', script, modulePath, filename], { encoding: 'utf8' });
    assert.equal(later.status, 2);
    assert.match(later.stdout, /blocked/);
    await fs.unlink(filename);
    const release = await createAuthenticatedPushGuard(filename).acquire({
      installationId: '00000000-0000-4000-8000-000000000001',
      metadataRevision: '42',
    });
    await release();
    await assert.rejects(fs.stat(filename), { code: 'ENOENT' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await fs.rm(filename, { force: true });
    await fs.rmdir(directory);
  }
});
