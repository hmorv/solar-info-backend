const { performance } = require('node:perf_hooks');
const {
  compareCondition,
  conditionIdentity,
} = require('../src/services/alarmRules');

const sizes = [1_000, 10_000, 100_000];

for (const size of sizes) {
  const memoryBeforeAllocation = process.memoryUsage().heapUsed;
  const alarms = Array.from({ length: size }, (_, index) => ({
    parameter: index % 2 === 0 ? 'kIndex' : 'solarFlux',
    condition: 'greater',
    value: index % 2 === 0 ? '5.0' : '100.00',
  }));
  const memoryAfterAllocation = process.memoryUsage().heapUsed;
  const start = performance.now();
  let matches = 0;
  let normalizations = 0;

  for (let index = 0; index < alarms.length; index += 1) {
    const alarm = alarms[index];
    const reading = index % 2 === 0 ? '6' : '120';
    const identity = conditionIdentity(
      alarm.parameter,
      alarm.condition,
      alarm.value
    );
    if (identity) {
      normalizations += 1;
    }
    if (
      compareCondition(
        alarm.parameter,
        alarm.condition,
        reading,
        alarm.value
      ) === 'MATCH'
    ) {
      matches += 1;
    }
  }

  const durationMs = performance.now() - start;
  const memoryAfterEvaluation = process.memoryUsage().heapUsed;
  console.log(JSON.stringify({
    alarms: size,
    comparisons: size,
    normalizations,
    matches,
    durationMs: Number(durationMs.toFixed(3)),
    alarmDataHeapBytes: memoryAfterAllocation - memoryBeforeAllocation,
    evaluationHeapDeltaBytes:
      memoryAfterEvaluation - memoryAfterAllocation,
    databaseQueries: 0,
    databaseWrites: 0,
    firebaseCalls: 0,
  }));
}
