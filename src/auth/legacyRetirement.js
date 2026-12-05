const { inTransaction } = require('../db/transaction');

function createLegacyStateUnavailableError(cause) {
  const error = new Error('Legacy access state is unavailable');
  error.code = 'LEGACY_STATE_UNAVAILABLE';
  error.cause = cause;
  return error;
}

function parsePublicationTimestamp(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  ) {
    throw new TypeError('Publication timestamp must be ISO UTC with milliseconds');
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError('Publication timestamp is invalid');
  }
  return value.replace('T', ' ').replace('Z', '');
}

async function readLegacyAvailability(connection, {
  lock = true,
} = {}) {
  try {
    const lockClause = lock ? 'LOCK IN SHARE MODE' : '';
    const [rows] = await connection.execute(`
      SELECT
        singleton_id,
        published_at,
        legacy_cutoff_at,
        legacy_retired_at,
        (
          legacy_retired_at IS NOT NULL
          OR (
            legacy_cutoff_at IS NOT NULL
            AND legacy_cutoff_at <= UTC_TIMESTAMP(6)
          )
        ) AS retired
      FROM dxsun_system_state
      WHERE singleton_id = 1
      ${lockClause}
    `);
    if (rows.length !== 1) {
      throw createLegacyStateUnavailableError();
    }
    return {
      publishedAt: rows[0].published_at,
      cutoffAt: rows[0].legacy_cutoff_at,
      retiredAt: rows[0].legacy_retired_at,
      retired: Number(rows[0].retired) === 1,
    };
  } catch (error) {
    if (error.code === 'LEGACY_STATE_UNAVAILABLE') {
      throw error;
    }
    throw createLegacyStateUnavailableError(error);
  }
}

async function initializePublicationWindow(connection, publishedAtUtc) {
  const publication = parsePublicationTimestamp(publishedAtUtc);
  return inTransaction(connection, async () => {
    const [rows] = await connection.execute(`
      SELECT published_at, legacy_cutoff_at
      FROM dxsun_system_state
      WHERE singleton_id = 1
      FOR UPDATE
    `);
    if (rows.length !== 1) {
      throw createLegacyStateUnavailableError();
    }

    const current = rows[0];
    if (current.published_at !== null || current.legacy_cutoff_at !== null) {
      const [matches] = await connection.execute(
        `
          SELECT
            published_at = ? AS same_publication,
            legacy_cutoff_at = DATE_ADD(?, INTERVAL 90 DAY) AS same_cutoff
          FROM dxsun_system_state
          WHERE singleton_id = 1
        `,
        [publication, publication]
      );
      if (
        Number(matches[0].same_publication) === 1 &&
        Number(matches[0].same_cutoff) === 1
      ) {
        return { initialized: false };
      }
      const error = new Error('Legacy publication window is already fixed');
      error.code = 'LEGACY_WINDOW_ALREADY_FIXED';
      throw error;
    }

    const [result] = await connection.execute(
      `
        UPDATE dxsun_system_state
        SET
          published_at = ?,
          legacy_cutoff_at = DATE_ADD(?, INTERVAL 90 DAY)
        WHERE singleton_id = 1
          AND published_at IS NULL
          AND legacy_cutoff_at IS NULL
      `,
      [publication, publication]
    );
    if (result.affectedRows !== 1) {
      const error = new Error('Legacy publication window changed concurrently');
      error.code = 'LEGACY_WINDOW_RACE';
      throw error;
    }
    return { initialized: true };
  });
}

async function retireLegacyEarly(connection) {
  return inTransaction(connection, async () => {
    const [rows] = await connection.execute(`
      SELECT singleton_id, legacy_retired_at
      FROM dxsun_system_state
      WHERE singleton_id = 1
      FOR UPDATE
    `);
    if (rows.length !== 1) {
      throw createLegacyStateUnavailableError();
    }
    await connection.execute(`
      UPDATE dxsun_system_state
      SET legacy_retired_at = COALESCE(
        legacy_retired_at,
        UTC_TIMESTAMP(6)
      )
      WHERE singleton_id = 1
    `);
    return {
      retiredAt: rows[0].legacy_retired_at,
      changed: rows[0].legacy_retired_at === null,
    };
  });
}

function decideLegacyAvailability(state) {
  if (!state || typeof state.retired !== 'boolean') {
    throw createLegacyStateUnavailableError();
  }
  return state.retired
    ? { allowed: false, status: 410, code: 'LEGACY_API_DISABLED' }
    : { allowed: true };
}

module.exports = {
  createLegacyStateUnavailableError,
  decideLegacyAvailability,
  initializePublicationWindow,
  parsePublicationTimestamp,
  readLegacyAvailability,
  retireLegacyEarly,
};
