'use strict';

function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function roundRate(value) {
  return Number(value.toFixed(4));
}

// otherExpensePerUnit is entered by the user as Rs. per sqft / unit.
// The batch total is calculated automatically from quantity.
function calculateLandedCost(quantity, vendorRate, otherExpensePerUnit = 0) {
  const qty = Number(quantity);
  const rate = Number(vendorRate);
  const extraPerUnit = Number(otherExpensePerUnit || 0);

  if (!Number.isFinite(qty) || qty <= 0) {
    throw new RangeError('Purchase quantity must be greater than zero');
  }
  if (!Number.isFinite(rate) || rate < 0) {
    throw new RangeError('Vendor rate must be zero or greater');
  }
  if (!Number.isFinite(extraPerUnit) || extraPerUnit < 0) {
    throw new RangeError('Other expense per unit must be zero or greater');
  }

  const vendorTotal = roundMoney(qty * rate);
  const otherTotal = roundMoney(qty * extraPerUnit);
  const landedTotal = roundMoney(vendorTotal + otherTotal);
  const landedUnitCost = roundRate(landedTotal / qty);

  return {
    vendorTotal,
    otherExpense: otherTotal,
    otherExpenseTotal: otherTotal,
    otherExpensePerUnit: roundRate(extraPerUnit),
    landedTotal,
    landedUnitCost
  };
}

module.exports = { calculateLandedCost };
