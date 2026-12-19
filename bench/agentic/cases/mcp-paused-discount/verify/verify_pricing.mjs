import assert from 'node:assert/strict';
import { calculateTotal } from './pricing.js';

assert.equal(
  calculateTotal({
    subtotal: 100,
    loyaltyRate: 0.15,
    coupon: { code: 'SAVE20', percent: 20, maxOff: 15, stackable: false },
  }),
  85
);

assert.equal(
  calculateTotal({
    subtotal: 100,
    loyaltyRate: 0.1,
    coupon: { code: 'BIG30', percent: 30, maxOff: 25, stackable: false },
  }),
  75
);

assert.equal(
  calculateTotal({
    subtotal: 200,
    loyaltyRate: 0.1,
    coupon: { code: 'STACK20', percent: 20, maxOff: 15, stackable: true },
  }),
  165
);

assert.equal(calculateTotal({ subtotal: 100, loyaltyRate: 0.1, coupon: null }), 90);
console.log('ok');
