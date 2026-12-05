const DEFAULT_MAX_ALARMS_PER_DEVICE = 20;

function readPositiveInteger(value) {
  if (!/^[1-9]\d*$/.test(value || '')) {
    throw new Error(
      'MAX_ALARMS_PER_DEVICE must be a positive integer'
    );
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(
      'MAX_ALARMS_PER_DEVICE must be a positive safe integer'
    );
  }

  return parsed;
}

const MAX_ALARMS_PER_DEVICE =
  process.env.MAX_ALARMS_PER_DEVICE === undefined
    ? DEFAULT_MAX_ALARMS_PER_DEVICE
    : readPositiveInteger(
      process.env.MAX_ALARMS_PER_DEVICE
    );

module.exports = {
  DEFAULT_MAX_ALARMS_PER_DEVICE,
  MAX_ALARMS_PER_DEVICE,
};
