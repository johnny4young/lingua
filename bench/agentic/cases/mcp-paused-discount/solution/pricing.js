export function calculateTotal(order) {
  const subtotal = order.subtotal ?? 0;
  const loyalty = subtotal * (order.loyaltyRate ?? 0);
  let coupon = 0;
  if (order.coupon) {
    const rawCoupon = subtotal * ((order.coupon.percent ?? 0) / 100);
    coupon = order.coupon.maxOff == null ? rawCoupon : Math.min(rawCoupon, order.coupon.maxOff);
  }
  const discount =
    order.coupon && order.coupon.stackable === false
      ? Math.max(loyalty, coupon)
      : loyalty + coupon;
  return Number(Math.max(0, subtotal - discount).toFixed(2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(calculateTotal({ subtotal: 100, loyaltyRate: 0.1, coupon: null }));
}
