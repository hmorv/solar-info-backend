const PARAMETERS = new Set([
  'solarflux',
  'aindex',
  'kindex',
  'xray',
  'sunspots',
  'heliumline',
  'protonflux',
  'electronflux',
  'aurora',
  'normalization',
  'latdegree',
  'solarwind',
  'magneticfield',
]);

const CONDITIONS = new Set(['greater', 'less']);
const NON_NEGATIVE_PARAMETERS = new Set([
  'aindex',
  'solarflux',
  'protonflux',
  'electronflux',
  'solarwind',
]);
const INTEGER_PARAMETERS = new Set([
  'sunspots',
]);

function normalizeParameter(parameter) {
  return typeof parameter === 'string'
    ? parameter.toLowerCase().replace(/[-_ ]/g, '')
    : '';
}

function parseDecimal(value) {
  if (
    typeof value !== 'string' &&
    typeof value !== 'number'
  ) {
    return null;
  }

  if (
    typeof value === 'number' &&
    !Number.isFinite(value)
  ) {
    return null;
  }

  const text = String(value).trim();
  if (
    text.length === 0 ||
    text.length > 128 ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)
  ) {
    return null;
  }

  const numericValue = Number(text);
  if (!Number.isFinite(numericValue)) {
    return null;
  }

  const match = text.match(
    /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i
  );
  const exponent = Number(match[4] || 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 128) {
    return null;
  }

  let digits = `${match[2] || ''}${match[3] || ''}`
    .replace(/^0+/, '');
  let scale = (match[3] || '').length - exponent;
  const negative = match[1] === '-';

  if (digits.length === 0) {
    return {
      sign: 0,
      coefficient: 0n,
      scale: 0,
      canonical: '0',
    };
  }

  if (numericValue === 0) {
    return null;
  }

  while (digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    scale -= 1;
  }

  const coefficient = BigInt(digits);
  const sign = negative ? -1 : 1;
  const canonical = formatDecimal(sign, coefficient, scale);
  const storageValue = canonical.length <= 32
    ? canonical
    : formatScientific(sign, digits, scale);

  if (storageValue.length > 32) {
    return null;
  }

  return {
    sign,
    coefficient,
    scale,
    canonical,
    storageValue,
  };
}

function formatScientific(sign, digits, scale) {
  const exponent = digits.length - 1 - scale;
  const mantissa = digits.length === 1
    ? digits
    : `${digits[0]}.${digits.slice(1)}`;
  return `${sign < 0 ? '-' : ''}${mantissa}e${exponent}`;
}

function formatDecimal(sign, coefficient, scale) {
  if (coefficient === 0n || sign === 0) {
    return '0';
  }

  let digits = coefficient.toString();
  let result;

  if (scale <= 0) {
    result = digits + '0'.repeat(-scale);
  } else if (scale >= digits.length) {
    result = `0.${'0'.repeat(scale - digits.length)}${digits}`;
  } else {
    const splitAt = digits.length - scale;
    result = `${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
  }

  return sign < 0 ? `-${result}` : result;
}

function compareDecimals(left, right) {
  if (left.sign !== right.sign) {
    return left.sign < right.sign ? -1 : 1;
  }
  if (left.sign === 0) {
    return 0;
  }

  const scale = Math.max(left.scale, right.scale);
  const leftValue =
    left.coefficient * 10n ** BigInt(scale - left.scale);
  const rightValue =
    right.coefficient * 10n ** BigInt(scale - right.scale);
  const magnitudeComparison =
    leftValue === rightValue
      ? 0
      : leftValue < rightValue
        ? -1
        : 1;

  return left.sign < 0
    ? -magnitudeComparison
    : magnitudeComparison;
}

function parseXray(value) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }

  const match = String(value)
    .trim()
    .match(/^([ABCXM])((?:\d+(?:\.\d*)?|\.\d+))$/i);
  if (!match) {
    return null;
  }

  const magnitude = parseDecimal(match[2]);
  if (!magnitude || magnitude.sign < 0) {
    return null;
  }

  const classLetter = match[1].toUpperCase();
  const classPower = {
    A: 8,
    B: 7,
    C: 6,
    M: 5,
    X: 4,
  }[classLetter];

  return {
    classLetter,
    magnitude,
    irradiance: {
      sign: magnitude.sign,
      coefficient: magnitude.coefficient,
      scale: magnitude.scale + classPower,
    },
    normalized: `${classLetter}${magnitude.canonical}`,
  };
}

function isValidThreshold(parameter, value) {
  const key = normalizeParameter(parameter);
  if (!PARAMETERS.has(key)) {
    return false;
  }

  if (key === 'xray') {
    const parsed = parseXray(value);
    return Boolean(
      parsed &&
      parsed.magnitude.sign > 0 &&
      String(value).trim().length <= 32
    );
  }

  const parsed = parseDecimal(value);
  if (!parsed) {
    return false;
  }

  if (key === 'kindex') {
    return (
      parsed.sign >= 0 &&
      parsed.scale <= 0 &&
      compareDecimals(parsed, parseDecimal(9)) <= 0
    );
  }

  if (INTEGER_PARAMETERS.has(key)) {
    return parsed.sign >= 0 && parsed.scale <= 0;
  }

  if (NON_NEGATIVE_PARAMETERS.has(key)) {
    return parsed.sign >= 0;
  }

  return true;
}

function isValidReading(parameter, value) {
  const key = normalizeParameter(parameter);
  if (!PARAMETERS.has(key)) {
    return false;
  }
  if (key === 'xray') {
    return Boolean(parseXray(value));
  }

  const parsed = parseDecimal(value);
  if (!parsed) {
    return false;
  }
  if (key === 'kindex') {
    return (
      parsed.sign >= 0 &&
      parsed.scale <= 0 &&
      compareDecimals(parsed, parseDecimal(9)) <= 0
    );
  }
  if (INTEGER_PARAMETERS.has(key)) {
    return parsed.sign >= 0 && parsed.scale <= 0;
  }
  if (NON_NEGATIVE_PARAMETERS.has(key)) {
    return parsed.sign >= 0;
  }
  return true;
}

function normalizeThreshold(parameter, value) {
  const key = normalizeParameter(parameter);
  if (key === 'xray') {
    return parseXray(value)
      ? String(value).trim().toUpperCase()
      : null;
  }
  const parsed = parseDecimal(value);
  if (!parsed) {
    return null;
  }
  const legacyNormalized = String(Number(value));
  const normalizedParsed = parseDecimal(legacyNormalized);
  return normalizedParsed?.canonical === parsed.canonical
    ? legacyNormalized
    : parsed.storageValue;
}

function conditionIdentity(parameter, condition, value) {
  const key = normalizeParameter(parameter);
  if (!PARAMETERS.has(key) || !CONDITIONS.has(condition)) {
    return null;
  }

  if (key === 'xray') {
    const parsed = parseXray(value);
    return parsed
      ? `${key}|${condition}|${formatDecimal(
        parsed.irradiance.sign,
        parsed.irradiance.coefficient,
        parsed.irradiance.scale
      )}`
      : null;
  }

  const parsed = parseDecimal(value);
  return parsed
    ? `${key}|${condition}|${parsed.canonical}`
    : null;
}

function compareCondition(parameter, condition, currentValue, thresholdValue) {
  const key = normalizeParameter(parameter);
  if (!PARAMETERS.has(key) || !CONDITIONS.has(condition)) {
    return 'UNKNOWN';
  }

  let comparison;
  if (key === 'xray') {
    const current = parseXray(currentValue);
    const threshold = parseXray(thresholdValue);
    if (
      !isValidReading(key, currentValue) ||
      !current ||
      !threshold
    ) {
      return 'UNKNOWN';
    }
    comparison = compareDecimals(
      current.irradiance,
      threshold.irradiance
    );
  } else {
    const current = parseDecimal(currentValue);
    const threshold = parseDecimal(thresholdValue);
    if (
      !isValidReading(key, currentValue) ||
      !isValidThreshold(key, thresholdValue) ||
      !current ||
      !threshold
    ) {
      return 'UNKNOWN';
    }
    comparison = compareDecimals(current, threshold);
  }

  const matched = condition === 'greater'
    ? comparison >= 0
    : comparison <= 0;
  return matched ? 'MATCH' : 'NO_MATCH';
}

function conditionsEqual(left, right) {
  const leftIdentity = conditionIdentity(
    left.parameter,
    left.condition,
    left.value
  );
  const rightIdentity = conditionIdentity(
    right.parameter,
    right.condition,
    right.value
  );

  return leftIdentity !== null && leftIdentity === rightIdentity;
}

module.exports = {
  CONDITIONS,
  PARAMETERS,
  compareCondition,
  conditionIdentity,
  conditionsEqual,
  isValidReading,
  isValidThreshold,
  normalizeParameter,
  normalizeThreshold,
  parseDecimal,
  parseXray,
};
