'use strict';

const { movingAverage } = require('./stats');

const dailySignups = [12, 15, 9, 20, 18, 25, 30, 22, 19, 27, 31, 24, 28, 35];
const weekly = movingAverage(dailySignups, 7);

console.log(`Weeks: ${weekly.length}`);
weekly.forEach((average, index) => {
  console.log(`Week ending day ${index + 7}: ${average.toFixed(2)}`);
});
