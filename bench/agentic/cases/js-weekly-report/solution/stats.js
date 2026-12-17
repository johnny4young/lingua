'use strict';

/** Average of each consecutive window of `size` values. */
function movingAverage(values, size) {
  const result = [];
  for (let start = 0; start <= values.length - size; start += 1) {
    let sum = 0;
    for (let offset = 0; offset < size; offset += 1) sum += values[start + offset];
    result.push(sum / size);
  }
  return result;
}

module.exports = { movingAverage };
