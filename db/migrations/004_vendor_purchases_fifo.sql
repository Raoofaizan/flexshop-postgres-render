-- Vendor management, supplier-linked purchases, payment methods and FIFO stock costing.
-- Additive migration: preserves existing customers, invoices, inventory and payments.

CREATE TABLE IF NOT EXISTS vendors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  contact_person TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE inventory
  ADD COLUMN IF NOT EXISTS preferred_vendor_id TEXT REFERENCES vendors(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS vendor_purchases (
  id TEXT PRIMARY KEY,
  vendor_id TEXT NOT NULL REFERENCES vendors(id) ON DELETE RESTRICT,
  inventory_id TEXT NOT NULL REFERENCES inventory(id) ON DELETE RESTRICT,
  purchase_date DATE NOT NULL,
  quantity NUMERIC(16,4) NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL,
  unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
  total_amount NUMERIC(14,2) NOT NULL CHECK (total_amount >= 0),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vendor_purchases_vendor_idx ON vendor_purchases(vendor_id,purchase_date,created_at);
CREATE INDEX IF NOT EXISTS vendor_purchases_inventory_idx ON vendor_purchases(inventory_id,purchase_date,created_at);

CREATE TABLE IF NOT EXISTS vendor_payments (
  id TEXT PRIMARY KEY,
  vendor_id TEXT NOT NULL REFERENCES vendors(id) ON DELETE RESTRICT,
  purchase_id TEXT NOT NULL REFERENCES vendor_purchases(id) ON DELETE RESTRICT,
  payment_date DATE NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL CHECK (method IN ('cash','bank','cheque','other')),
  account_name TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vendor_payments_vendor_idx ON vendor_payments(vendor_id,payment_date,created_at);
CREATE INDEX IF NOT EXISTS vendor_payments_purchase_idx ON vendor_payments(purchase_id,payment_date,created_at);

CREATE TABLE IF NOT EXISTS inventory_lots (
  id TEXT PRIMARY KEY,
  inventory_id TEXT NOT NULL REFERENCES inventory(id) ON DELETE RESTRICT,
  vendor_id TEXT REFERENCES vendors(id) ON DELETE SET NULL,
  purchase_id TEXT REFERENCES vendor_purchases(id) ON DELETE RESTRICT,
  received_date DATE NOT NULL,
  original_quantity NUMERIC(16,4) NOT NULL CHECK (original_quantity >= 0),
  remaining_quantity NUMERIC(16,4) NOT NULL CHECK (remaining_quantity >= 0),
  unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  source TEXT NOT NULL DEFAULT 'purchase' CHECK (source IN ('purchase','opening','adjustment')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inventory_lots_fifo_idx ON inventory_lots(inventory_id,received_date,created_at,id);

ALTER TABLE invoice_items
  ADD COLUMN IF NOT EXISTS cogs_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

-- Historical invoice costs are retained from the purchase_rate recorded when the invoice was created.
UPDATE invoice_items
SET cogs_amount = ROUND(quantity * purchase_rate, 2)
WHERE cogs_amount = 0 AND quantity > 0 AND purchase_rate > 0;

CREATE TABLE IF NOT EXISTS invoice_item_costs (
  invoice_id TEXT NOT NULL,
  line_position INTEGER NOT NULL,
  lot_id TEXT NOT NULL REFERENCES inventory_lots(id) ON DELETE RESTRICT,
  quantity NUMERIC(16,4) NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
  total_cost NUMERIC(14,2) NOT NULL CHECK (total_cost >= 0),
  PRIMARY KEY(invoice_id,line_position,lot_id),
  FOREIGN KEY(invoice_id,line_position)
    REFERENCES invoice_items(invoice_id,line_position) ON DELETE CASCADE
);

ALTER TABLE inventory_uses
  ADD COLUMN IF NOT EXISTS cost_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS inventory_use_costs (
  inventory_use_id TEXT NOT NULL REFERENCES inventory_uses(id) ON DELETE CASCADE,
  lot_id TEXT NOT NULL REFERENCES inventory_lots(id) ON DELETE RESTRICT,
  quantity NUMERIC(16,4) NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
  total_cost NUMERIC(14,2) NOT NULL CHECK (total_cost >= 0),
  PRIMARY KEY(inventory_use_id,lot_id)
);

-- Treat the stock already present at migration time as opening stock.
-- This gives all existing stock a cost layer without changing inventory quantities.
INSERT INTO inventory_lots(
  id,inventory_id,vendor_id,purchase_id,received_date,
  original_quantity,remaining_quantity,unit_cost,source
)
SELECT
  'opening-' || i.id,
  i.id,
  i.preferred_vendor_id,
  NULL,
  CURRENT_DATE,
  i.qty,
  i.qty,
  i.prate,
  'opening'
FROM inventory i
WHERE i.qty > 0
  AND NOT EXISTS (
    SELECT 1 FROM inventory_lots l
    WHERE l.inventory_id = i.id
  );
