'use strict';

function calculateLandedCost(quantity, vendorRate, otherExpense = 0) {
  const qty = Number(quantity);
  const rate = Number(vendorRate);
  const extra = Number(otherExpense || 0);

  if (!Number.isFinite(qty) || qty <= 0) {
    throw new RangeError('Purchase quantity must be greater than zero');
  }
  if (!Number.isFinite(rate) || rate < 0) {
    throw new RangeError('Vendor rate must be zero or greater');
  }
  if (!Number.isFinite(extra) || extra < 0) {
    throw new RangeError('Other expense must be zero or greater');
  }

  const vendorTotal = Math.round((qty * rate + Number.EPSILON) * 100) / 100;
  const otherTotal = Math.round((extra + Number.EPSILON) * 100) / 100;
  const landedTotal = Math.round((vendorTotal + otherTotal + Number.EPSILON) * 100) / 100;
  const landedUnitCost = Number((landedTotal / qty).toFixed(4));

  return { vendorTotal, otherExpense: otherTotal, landedTotal, landedUnitCost };
}

module.exports = { calculateLandedCost };
