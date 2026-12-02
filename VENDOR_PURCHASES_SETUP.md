# Rohi Printers — Vendor & Purchase Accounting Update

This update adds vendor records, vendor-linked stock purchases, cash/bank/cheque payment tracking, FIFO inventory costing and gross-profit reporting.

## Files changed

- `public/app.js`
- `server.js`
- `db/database.js`
- `db/migrations/004_vendor_purchases_fifo.sql` (new)
- `tests/database.test.js` (updated test mock for FIFO cost layers)

## Before deploying

1. Sign in to Rohi Printers Manager.
2. Open Settings and download a fresh JSON backup.
3. Do not delete, reset or recreate the Neon PostgreSQL database.

## Deploy

Replace the three existing files above in your GitHub repository and add the new migration file at the exact path shown. Push/commit to `main`. Render will deploy the code and run migration `004_vendor_purchases_fifo.sql` automatically through the existing migration runner.

No new environment variables or npm packages are required.

## How to use

1. Open **Vendors & Purchases** and add each supplier.
2. When creating a new inventory item, select its preferred vendor. If you enter opening stock, its purchase cost and any initial payment are recorded against that vendor.
3. Existing products can be linked to a preferred vendor from the **Preferred Vendor** column in Inventory. For future stock receipts, open **Inventory → Receive Stock / New Purchase**. Select vendor and product, enter quantity, unit purchase cost, amount paid now, payment method and bank/account/reference details.
4. To make a later instalment, open **Vendors & Purchases → Pay Vendor / Record Payment**. Select the vendor and its outstanding purchase, then record the payment.
5. Dashboard and Reports show vendor purchases, vendor payments, outstanding payables, cost of goods sold and gross profit.

## Accounting rules

- Stock received increases inventory and creates a FIFO cost layer linked to its vendor and purchase.
- Stock sold on an invoice decreases inventory and consumes the oldest available cost layers first.
- **Gross Profit = Net Sales (after invoice discounts) − FIFO Cost of Goods Sold.**
- Vendor payments are recorded as cash/bank outflows and reduce the vendor payable. They are not subtracted a second time from gross profit; the cost of the stock sold is already included in Cost of Goods Sold. This avoids double-counting purchases that remain in inventory.
- Operating expenses, payroll and manual non-sale stock usage are deducted separately to estimate net profit.

## Existing data

Migration `004` is additive. It preserves existing customers, invoices, payments and stock quantities. Existing on-hand inventory is represented as an opening FIFO layer using the current saved purchase rate. Existing invoice cost is retained from each saved invoice item's historical `purchase_rate`.

Vendor purchase history from before this feature cannot be reconstructed automatically because it was not previously recorded. Add vendors and record new purchases from this update onward. If historical vendor balances are required, reconcile them separately before entering opening vendor balances.

## Checks

Run locally:

```bash
npm run check
npm test
```

The automated tests (11 passing) cover invoice stock changes, FIFO cost allocation, invoice edits/deletes, vendor screen rendering, gross-profit calculation, overselling validation and existing frontend/security checks. A live Render + Neon deployment test is still required after pushing.
