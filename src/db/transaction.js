async function inTransaction(connection, operation) {
  await connection.beginTransaction();
  try {
    const result = await operation();
    if (result && result.commit === false) {
      await connection.rollback();
    } else {
      await connection.commit();
    }
    return result;
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      error.rollbackError = rollbackError;
    }
    throw error;
  }
}

async function inTransactionWithDeadlockRetry(
  connection,
  operation,
  maxRetries = 1
) {
  let retries = 0;
  while (true) {
    try {
      return await inTransaction(connection, operation);
    } catch (error) {
      if (error.code !== 'ER_LOCK_DEADLOCK' || retries >= maxRetries) {
        throw error;
      }
      retries += 1;
    }
  }
}

module.exports = {
  inTransaction,
  inTransactionWithDeadlockRetry,
};
