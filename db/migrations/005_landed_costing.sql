-- Purchase costing: vendor unit rate + allocated freight/ink/wastage/other cost.
-- Vendor payable remains the supplier's invoice amount; landed cost is capitalized into stock.

ALTER TABLE vendor_purchases
  ADD COLUMN IF NOT EXISTS other_expense_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS landed_unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS selling_rate NUMERIC(14,4) NOT NULL DEFAULT 0;

-- Existing purchase lots already used their old unit_cost as the stock cost.
-- Preserve that cost as the landed cost for historical purchases.
UPDATE vendor_purchases
SET landed_unit_cost = unit_cost,
    selling_rate = COALESCE((SELECT i.srate FROM inventory i WHERE i.id = vendor_purchases.inventory_id), 0)
WHERE landed_unit_cost = 0;

-- Keep any old purchase's cost layers aligned with the historical unit cost.
UPDATE inventory_lots l
SET unit_cost = vp.landed_unit_cost
FROM vendor_purchases vp
WHERE l.purchase_id = vp.id
  AND l.unit_cost = 0;

CREATE INDEX IF NOT EXISTS vendor_purchases_date_idx
  ON vendor_purchases(purchase_date, created_at);
