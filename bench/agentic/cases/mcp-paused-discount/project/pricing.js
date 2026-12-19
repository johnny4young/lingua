export function calculateTotal(order) {
  const subtotal = order.subtotal ?? 0;
  const loyalty = subtotal * (order.loyaltyRate ?? 0);
  const coupon = order.coupon ? subtotal * ((order.coupon.percent ?? 0) / 100) : 0;
  return Number((subtotal - loyalty - coupon).toFixed(2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(calculateTotal({ subtotal: 100, loyaltyRate: 0.1, coupon: null }));
}
