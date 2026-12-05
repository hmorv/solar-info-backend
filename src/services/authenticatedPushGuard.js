const fs = require('node:fs/promises');
const path = require('node:path');

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function createAuthenticatedPushGuard(filename) {
  async function acquire({ installationId, metadataRevision }) {
    if (!filename || !path.isAbsolute(filename)) {
      throw new Error('Authenticated push guard is unavailable');
    }
    if (typeof installationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(installationId) ||
      typeof metadataRevision !== 'string' ||
      !/^(0|[1-9][0-9]{0,19})$/.test(metadataRevision) ||
      BigInt(metadataRevision) > 18446744073709551615n) {
      throw new Error('Authenticated push guard context is invalid');
    }
    const directory = path.dirname(filename);
    const directoryStat = await fs.lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error('Authenticated push guard directory is invalid');
    }
    const handle = await fs.open(filename, 'wx', 0o600);
    let identity;
    try {
      await handle.writeFile(JSON.stringify({ version: 1, installationId, metadataRevision }) + '\n');
      await handle.sync();
      identity = await handle.stat();
    } finally {
      await handle.close();
    }
    await syncDirectory(directory);
    return async () => {
      const current = await fs.lstat(filename);
      if (!current.isFile() || current.ino !== identity.ino || current.dev !== identity.dev) {
        throw new Error('Authenticated push guard ownership changed');
      }
      await fs.unlink(filename);
      await syncDirectory(directory);
    };
  }
  return { acquire };
}

module.exports = { createAuthenticatedPushGuard };
