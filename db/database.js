'use strict';
const crypto=require('node:crypto');
const {Pool}=require('pg');
const {ApiError,text,number,date,id,choice,money,list}=require('./validation');
const {migrate}=require('./migrate');
const {allocateLedgerPayments}=require('./invoice-balances');
const {calculateLandedCost}=require('./costing');
const COLLECTIONS=['customers','invoices','inventory','jobs','expenses','staff','payments','staffLedger','inventoryUses','vendors','vendorPurchases','vendorPayments','inventoryLots','invoiceItemCosts','inventoryUseCosts'];
const STATUSES=['Pending','Printing','Ready','Delivered'];
const TYPES=['roll','ink','accessory'];
const LEDGER_TYPES=['loan','advance','repayment'];
const newId=()=>crypto.randomUUID();
const dbURL=process.env.DATABASE_URL;
if (!dbURL) throw new Error('Missing DATABASE_URL. Copy .env.example to .env and configure a PostgreSQL database.');
// The Neon DATABASE_URL already contains sslmode=require; pg reads this parameter.
const pool=new Pool({connectionString:dbURL,max:5,connectionTimeoutMillis:15000,idleTimeoutMillis:30000});
pool.on('error',error=>console.error('PostgreSQL idle connection error:',error.message));

async function transaction(fn) {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const value=await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try {await client.query('ROLLBACK');} catch(e) {console.error('ROLLBACK failed:',e.message);}
    throw error;
  } finally {client.release();}
}
const query=(sql,params=[])=>pool.query(sql,params);

function hashPassword(password) {
  const salt=crypto.randomBytes(16).toString('hex');
  const key=crypto.scryptSync(password,salt,64).toString('hex');
  return `scrypt$${salt}$${key}`;
}
function checkPassword(password,hash) {
  if (typeof password!=='string' || typeof hash!=='string') return false;
  const [method,salt,hex]=hash.split('$');
  if (method!=='scrypt' || !/^[a-f0-9]{32}$/i.test(salt||'') || !/^[a-f0-9]{128}$/i.test(hex||'')) return false;
  const candidate=crypto.scryptSync(password,salt,64);
  return crypto.timingSafeEqual(candidate,Buffer.from(hex,'hex'));
}
async function ensureAdmin() {
  const row=await query('SELECT COUNT(*)::int AS count FROM admins');
  if(row.rows[0].count) return;
  const email=(process.env.ADMIN_EMAIL||'').trim().toLowerCase();
  const password=process.env.ADMIN_PASSWORD;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || password.length<12)
    throw new Error('First start: ADMIN_EMAIL must be an email and ADMIN_PASSWORD must have at least 12 characters.');
  await query('INSERT INTO admins(id,email,password_hash) VALUES ($1,$2,$3) ON CONFLICT(email) DO NOTHING',[newId(),email,hashPassword(password)]);
  console.log('Initial administrator account created for:',email);
}
async function init() {await migrate(pool);await ensureAdmin();}

async function getData(conn=pool) {
  const results=await Promise.all([
    conn.query('SELECT id,cust_id AS "custId",name,phone,addr FROM customers ORDER BY created_at,id'),
    conn.query('SELECT id,type,company,name,unit,roll_size::float8 AS "rollSize",qty::float8 AS qty,prate::float8 AS prate,srate::float8 AS srate,preferred_vendor_id AS "preferredVendorId" FROM inventory ORDER BY created_at,id'),
    conn.query('SELECT id,no,customer_id AS "customerId",to_char(date,\'YYYY-MM-DD\') AS date,total::float8 AS total,paid_amt::float8 AS "paidAmt",discount::float8 AS discount,notes,created_at AS "createdAt" FROM invoices ORDER BY date,created_at,id'),
    conn.query('SELECT invoice_id AS "invoiceId",line_position AS position,item_id AS "itemId",description AS "desc",quantity::float8 AS sqft,unit,rate::float8 AS rate,purchase_rate::float8 AS "purchaseRate",amount::float8 AS amount,cogs_amount::float8 AS "cogsAmount" FROM invoice_items ORDER BY invoice_id,line_position'),
    conn.query('SELECT id,invoice_id AS "invId",description AS "desc",to_char(due_date,\'YYYY-MM-DD\') AS due,status FROM jobs ORDER BY created_at,id'),
    conn.query('SELECT id,to_char(date,\'YYYY-MM-DD\') AS date,category AS cat,amount::float8 AS amount FROM expenses ORDER BY created_at,id'),
    conn.query('SELECT id,name,role,salary::float8 AS sal FROM staff ORDER BY created_at,id'),
    conn.query('SELECT id,customer_id AS "customerId",to_char(date,\'YYYY-MM-DD\') AS date,amount::float8 AS amount,note FROM payments ORDER BY date,created_at,id'),
    conn.query('SELECT id,staff_id AS "staffId",to_char(date,\'YYYY-MM-DD\') AS date,type,amount::float8 AS amount,note FROM staff_ledger ORDER BY created_at,id'),
    conn.query('SELECT id,inventory_id AS "itemId",to_char(use_date,\'YYYY-MM-DD\') AS date,quantity::float8 AS qty,note,cost_amount::float8 AS "costAmount" FROM inventory_uses ORDER BY use_date,created_at,id'),
    conn.query('SELECT id,name,phone,address,contact_person AS "contactPerson",notes FROM vendors ORDER BY name,id'),
    conn.query(`SELECT vp.id,vp.vendor_id AS "vendorId",vp.inventory_id AS "inventoryId",to_char(vp.purchase_date,'YYYY-MM-DD') AS date,vp.quantity::float8 AS quantity,vp.unit,vp.unit_cost::float8 AS "unitCost",vp.other_expense_amount::float8 AS "otherExpenseAmount",vp.landed_unit_cost::float8 AS "landedUnitCost",vp.selling_rate::float8 AS "sellingRate",vp.total_amount::float8 AS total,vp.note,
      COALESCE(SUM(vpay.amount),0)::float8 AS "paidAmount",
      (vp.total_amount-COALESCE(SUM(vpay.amount),0))::float8 AS balance
      FROM vendor_purchases vp LEFT JOIN vendor_payments vpay ON vpay.purchase_id=vp.id
      GROUP BY vp.id ORDER BY vp.purchase_date DESC,vp.created_at DESC`),
    conn.query('SELECT id,vendor_id AS "vendorId",purchase_id AS "purchaseId",to_char(payment_date,\'YYYY-MM-DD\') AS date,amount::float8 AS amount,method,account_name AS "accountName",reference,note FROM vendor_payments ORDER BY payment_date DESC,created_at DESC'),
    conn.query('SELECT id,inventory_id AS "inventoryId",vendor_id AS "vendorId",purchase_id AS "purchaseId",to_char(received_date,\'YYYY-MM-DD\') AS date,original_quantity::float8 AS "originalQuantity",remaining_quantity::float8 AS "remainingQuantity",unit_cost::float8 AS "unitCost",source FROM inventory_lots ORDER BY inventory_id,received_date,created_at,id'),
    conn.query('SELECT invoice_id AS "invoiceId",line_position AS "linePosition",lot_id AS "lotId",quantity::float8 AS quantity,unit_cost::float8 AS "unitCost",total_cost::float8 AS "totalCost" FROM invoice_item_costs ORDER BY invoice_id,line_position,lot_id'),
    conn.query('SELECT inventory_use_id AS "inventoryUseId",lot_id AS "lotId",quantity::float8 AS quantity,unit_cost::float8 AS "unitCost",total_cost::float8 AS "totalCost" FROM inventory_use_costs ORDER BY inventory_use_id,lot_id')
  ]);
  const invoices=results[2].rows.map(row=>({...row,items:[]}));
  const invById=new Map(invoices.map(row=>[row.id,row]));
  for (const {invoiceId,position,...line} of results[3].rows) {
    const invoice=invById.get(invoiceId);
    if(invoice) invoice.items.push(line);
  }
  allocateLedgerPayments(invoices,results[7].rows);
  return {
    customers:results[0].rows,
    inventory:results[1].rows,
    invoices,
    jobs:results[4].rows,
    expenses:results[5].rows,
    staff:results[6].rows,
    payments:results[7].rows,
    staffLedger:results[8].rows,
    inventoryUses:results[9].rows,
    vendors:results[10].rows,
    vendorPurchases:results[11].rows,
    vendorPayments:results[12].rows,
    inventoryLots:results[13].rows,
    invoiceItemCosts:results[14].rows,
    inventoryUseCosts:results[15].rows
  };
}

async function createCustomer(body) {
  const name=text(body.name,'Customer name',150),phone=text(body.phone??'','Phone',80,{optional:true}),addr=text(body.addr??'','Address',500,{optional:true});
  return transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock(7712, 11)');
    const found=await client.query("SELECT COALESCE(MAX(SUBSTRING(cust_id FROM 2)::int),0)+1 AS num FROM customers WHERE cust_id ~ '^C[0-9]{1,9}$'");
    const custId='C'+String(found.rows[0].num).padStart(4,'0');
    const row={id:newId(),custId,name,phone,addr};
    await client.query('INSERT INTO customers(id,cust_id,name,phone,addr) VALUES($1,$2,$3,$4,$5)',[row.id,custId,name,phone,addr]);
    return row;
  });
}
async function deleteCustomer(customerId) {const r=await query('DELETE FROM customers WHERE id=$1',[id(customerId)]);if(!r.rowCount)throw new ApiError(404,'Customer not found');}

async function createInventory(body) {
  const type=choice(body.type,TYPES,'Item type');
  const company=text(body.company,'Company',120);
  const name=text(body.name,'Item name',150);
  const unit=type==='roll'?'sqft':type==='ink'?'liter':text(body.unit,'Unit',25);
  const rollSize=type==='roll'?number(body.rollSize,'Roll size',{min:0.0001,max:1e8,positive:true}):1;
  const qty=number(body.qty,'Quantity',{max:1e9});
  const prate=number(body.prate,'Purchase rate',{max:1e8});
  const srate=number(body.srate,'Selling rate',{max:1e8});
  const preferredVendorId=body.preferredVendorId?id(body.preferredVendorId,'Preferred vendor ID'):null;
  const initialPaid=money(number(body.initialPaid??0,'Initial amount paid',{max:1e10}));
  const initialMethod=choice(body.initialPaymentMethod||'cash',['cash','bank','cheque','other'],'Payment method');
  const purchaseDate=date(body.purchaseDate||new Date().toISOString().slice(0,10));
  if(initialPaid>0&&!preferredVendorId)throw new ApiError(400,'Select a vendor to record an opening stock payment');
  if(initialPaid>0&&qty<=0)throw new ApiError(400,'Opening stock quantity is required to record an initial payment');
  const item={id:newId(),type,company,name,unit,rollSize,qty,prate,srate,preferredVendorId};
  await transaction(async client=>{
    if(preferredVendorId){
      const v=await client.query('SELECT id FROM vendors WHERE id=$1',[preferredVendorId]);
      if(!v.rowCount)throw new ApiError(400,'Selected vendor was not found');
    }
    await client.query('INSERT INTO inventory(id,type,company,name,unit,roll_size,qty,prate,srate,preferred_vendor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [item.id,type,company,name,unit,rollSize,qty,prate,srate,preferredVendorId]);
    if(qty>0){
      if(preferredVendorId){
        const total=money(qty*prate);
        if(initialPaid>total)throw new ApiError(400,'Initial payment cannot exceed opening purchase total');
        const purchaseId=newId();
        await client.query('INSERT INTO vendor_purchases(id,vendor_id,inventory_id,purchase_date,quantity,unit,unit_cost,total_amount,note,other_expense_amount,landed_unit_cost,selling_rate) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$7,$10)',
          [purchaseId,preferredVendorId,item.id,purchaseDate,qty,unit,prate,total,'Initial inventory stock',srate]);
        await client.query('INSERT INTO inventory_lots(id,inventory_id,vendor_id,purchase_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [newId(),item.id,preferredVendorId,purchaseId,purchaseDate,qty,qty,prate,'purchase']);
        if(initialPaid>0){
          await client.query('INSERT INTO vendor_payments(id,vendor_id,purchase_id,payment_date,amount,method,account_name,reference,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
            [newId(),preferredVendorId,purchaseId,purchaseDate,initialPaid,initialMethod,text(body.initialAccountName??'','Account name',120,{optional:true}),text(body.initialReference??'','Payment reference',120,{optional:true}),'Initial stock payment']);
        }
      }else{
        await client.query('INSERT INTO inventory_lots(id,inventory_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [newId(),item.id,purchaseDate,qty,qty,prate,'opening']);
      }
    }
  });
  return item;
}

async function restockInventory(itemId,amount) {
  // Compatibility endpoint for stock adjustments. New stock purchases should use createVendorPurchase.
  const delta=number(amount,'Restock quantity',{min:0.0001,max:1e8,positive:true});
  await transaction(async client=>{
    const r=await client.query('SELECT id,prate::float8 AS prate FROM inventory WHERE id=$1 FOR UPDATE',[id(itemId)]);
    if(!r.rowCount)throw new ApiError(404,'Inventory item not found');
    const item=await client.query("UPDATE inventory SET qty=qty + (CASE WHEN type='roll' THEN roll_size*$1 ELSE $1 END) WHERE id=$2 RETURNING unit,roll_size::float8 AS \"rollSize\"",[delta,itemId]);
    const actualQty=Number(item.rows[0].unit==='sqft'&&item.rows[0].rollSize>1?delta*item.rows[0].rollSize:delta);
    await client.query('INSERT INTO inventory_lots(id,inventory_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,CURRENT_DATE,$3,$3,$4,$5)',[newId(),itemId,actualQty,r.rows[0].prate,'adjustment']);
  });
}


// ---------- VENDORS AND PURCHASES ----------
const PAYMENT_METHODS=['cash','bank','cheque','other'];

async function createVendor(body){
  const row={
    id:newId(),
    name:text(body.name,'Vendor name',150),
    phone:text(body.phone??'','Vendor phone',80,{optional:true}),
    address:text(body.address??'','Vendor address',500,{optional:true}),
    contactPerson:text(body.contactPerson??'','Contact person',150,{optional:true}),
    notes:text(body.notes??'','Vendor notes',1000,{optional:true})
  };
  await query('INSERT INTO vendors(id,name,phone,address,contact_person,notes) VALUES($1,$2,$3,$4,$5,$6)',Object.values(row));
  return row;
}

async function deleteVendor(vendorId){
  const r=await query('DELETE FROM vendors WHERE id=$1',[id(vendorId)]);
  if(!r.rowCount)throw new ApiError(404,'Vendor not found');
}

async function createVendorPurchase(body){
  const vendorId=id(body.vendorId,'Vendor');
  const inventoryId=id(body.inventoryId,'Inventory item');
  const purchaseDate=date(body.date);
  const quantity=number(body.quantity,'Purchase quantity',{min:0.0001,max:1e8,positive:true});
  const unitCost=Number(number(body.unitCost,'Vendor purchase rate per unit',{max:1e8}).toFixed(4));
  // New UI sends a per-unit amount (e.g. Rs. 8 per sqft).
  // Older clients may still send `otherExpense` as a whole-batch total.
  const otherExpensePerUnit = body.otherExpensePerUnit !== undefined
    ? number(body.otherExpensePerUnit,'Other expense per unit',{max:1e8})
    : number(body.otherExpense??0,'Other landed expenses',{max:1e10}) / quantity;
  const costing=calculateLandedCost(quantity,unitCost,otherExpensePerUnit);
  const otherExpense=costing.otherExpense;
  const landedUnitCost=costing.landedUnitCost;
  const vendorTotal=costing.vendorTotal;
  const landedTotal=costing.landedTotal;
  if(vendorTotal>999999999999.99||landedTotal>999999999999.99||landedUnitCost>1e10)throw new ApiError(400,'Purchase cost is above the supported database limit');
  const paidAmount=money(number(body.paidAmount??0,'Amount paid to vendor',{max:1e10}));
  const method=choice(body.method||'cash',PAYMENT_METHODS,'Payment method');
  const accountName=text(body.accountName??'','Cash / bank account',120,{optional:true});
  const reference=text(body.reference??'','Payment reference',120,{optional:true});
  const note=text(body.note??'','Purchase note',500,{optional:true});
  if(paidAmount>vendorTotal)throw new ApiError(400,'Vendor payment cannot exceed the vendor invoice amount (excluding other landed expenses)');
  const purchaseId=newId();
  let sellingRate=0;
  await transaction(async client=>{
    const vendor=await client.query('SELECT id FROM vendors WHERE id=$1',[vendorId]);
    if(!vendor.rowCount)throw new ApiError(404,'Vendor not found');
    const item=await client.query('SELECT id,unit,srate::float8 AS srate FROM inventory WHERE id=$1 FOR UPDATE',[inventoryId]);
    if(!item.rowCount)throw new ApiError(404,'Inventory item not found');
    if(item.rows[0].unit!==body.unit && body.unit)throw new ApiError(400,'Purchase unit does not match inventory unit');
    sellingRate=body.sellingRate===undefined||body.sellingRate===null||body.sellingRate===''?
      Number(item.rows[0].srate||0):money(number(body.sellingRate,'Selling rate',{max:1e8}));
    await client.query(
      'INSERT INTO vendor_purchases(id,vendor_id,inventory_id,purchase_date,quantity,unit,unit_cost,total_amount,note,other_expense_amount,landed_unit_cost,selling_rate) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
      [purchaseId,vendorId,inventoryId,purchaseDate,quantity,item.rows[0].unit,unitCost,vendorTotal,note,otherExpense,landedUnitCost,sellingRate]
    );
    // FIFO inventory cost is the fully loaded cost, not just the vendor's rate.
    await client.query(
      'INSERT INTO inventory_lots(id,inventory_id,vendor_id,purchase_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8)',
      [newId(),inventoryId,vendorId,purchaseId,purchaseDate,quantity,landedUnitCost,'purchase']
    );
    // The latest default cost/rate are shown on the inventory master for future purchases/sales.
    await client.query(
      'UPDATE inventory SET qty=qty+$1,prate=$2,srate=$3,preferred_vendor_id=$4 WHERE id=$5',
      [quantity,landedUnitCost,sellingRate,vendorId,inventoryId]
    );
    // Supplier payable includes only the vendor bill; the calculated batch other expense is capitalized into stock cost.
    if(paidAmount>0){
      await client.query(
        'INSERT INTO vendor_payments(id,vendor_id,purchase_id,payment_date,amount,method,account_name,reference,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [newId(),vendorId,purchaseId,purchaseDate,paidAmount,method,accountName,reference,note]
      );
    }
  });
  return {
    id:purchaseId,vendorId,inventoryId,date:purchaseDate,quantity,
    unitCost,otherExpense,otherExpensePerUnit:costing.otherExpensePerUnit,landedUnitCost,landedTotal,sellingRate,
    total:vendorTotal,paidAmount,balance:money(vendorTotal-paidAmount)
  };
}

async function createVendorPayment(body){
  const vendorId=id(body.vendorId,'Vendor');
  const purchaseId=id(body.purchaseId,'Purchase');
  const paymentDate=date(body.date);
  const amount=money(number(body.amount,'Payment amount',{min:0.01,max:1e10,positive:true}));
  const method=choice(body.method,PAYMENT_METHODS,'Payment method');
  const accountName=text(body.accountName??'','Cash / bank account',120,{optional:true});
  const reference=text(body.reference??'','Payment reference',120,{optional:true});
  const note=text(body.note??'','Payment note',500,{optional:true});
  const paymentId=newId();
  await transaction(async client=>{
    const purchase=await client.query('SELECT id,vendor_id,total_amount::float8 AS total FROM vendor_purchases WHERE id=$1 FOR UPDATE',[purchaseId]);
    if(!purchase.rowCount)throw new ApiError(404,'Purchase not found');
    if(purchase.rows[0].vendor_id!==vendorId)throw new ApiError(400,'Selected purchase does not belong to this vendor');
    const paid=await client.query('SELECT COALESCE(SUM(amount),0)::float8 AS amount FROM vendor_payments WHERE purchase_id=$1',[purchaseId]);
    const balance=money(purchase.rows[0].total-Number(paid.rows[0].amount));
    if(amount>balance+0.005)throw new ApiError(400,`Payment exceeds purchase outstanding balance (${balance.toFixed(2)})`);
    await client.query('INSERT INTO vendor_payments(id,vendor_id,purchase_id,payment_date,amount,method,account_name,reference,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [paymentId,vendorId,purchaseId,paymentDate,amount,method,accountName,reference,note]);
  });
  return {id:paymentId,vendorId,purchaseId,date:paymentDate,amount,method,accountName,reference,note};
}

async function deleteVendorPayment(paymentId){
  const r=await query('DELETE FROM vendor_payments WHERE id=$1',[id(paymentId)]);
  if(!r.rowCount)throw new ApiError(404,'Vendor payment not found');
}


async function setInventoryVendor(itemId,vendorId){
  const inventoryId=id(itemId,'Inventory item');
  const selectedVendor=vendorId?id(vendorId,'Vendor'):null;
  if(selectedVendor){
    const vendor=await query('SELECT id FROM vendors WHERE id=$1',[selectedVendor]);
    if(!vendor.rowCount)throw new ApiError(404,'Vendor not found');
  }
  const r=await query('UPDATE inventory SET preferred_vendor_id=$1 WHERE id=$2 RETURNING id',[selectedVendor,inventoryId]);
  if(!r.rowCount)throw new ApiError(404,'Inventory item not found');
  return {id:inventoryId,preferredVendorId:selectedVendor};
}

async function deleteInventory(itemId) {const r=await query('DELETE FROM inventory WHERE id=$1',[id(itemId)]);if(!r.rowCount)throw new ApiError(404,'Inventory item not found');}

async function consumeLots(client,inventoryId,quantity){
  const lots=await client.query(
    'SELECT id,remaining_quantity::float8 AS remaining,unit_cost::float8 AS "unitCost" FROM inventory_lots WHERE inventory_id=$1 AND remaining_quantity>0 ORDER BY received_date,created_at,id FOR UPDATE',
    [inventoryId]
  );
  let remaining=quantity;
  let totalCost=0;
  const allocations=[];
  for(const lot of lots.rows){
    if(remaining<=0.00000001)break;
    const take=Math.min(remaining,Number(lot.remaining));
    if(take<=0)continue;
    const cost=money(take*Number(lot.unitCost));
    await client.query('UPDATE inventory_lots SET remaining_quantity=remaining_quantity-$1 WHERE id=$2',[take,lot.id]);
    allocations.push({lotId:lot.id,quantity:take,unitCost:Number(lot.unitCost),totalCost:cost});
    totalCost+=cost;
    remaining-=take;
  }
  if(remaining>0.00001){
    throw new ApiError(409,`FIFO cost layers are short by ${remaining.toFixed(4)} units. Check inventory stock and purchase records before saving.`);
  }
  return {allocations,totalCost:money(totalCost),averageCost:quantity?money(totalCost/quantity):0};
}

async function createInventoryUse(body) {
  const itemId=id(body.itemId,'Inventory ID');
  const useDate=date(body.date);
  const qty=number(body.qty,'Used quantity',{min:0.0001,max:1e8,positive:true});
  const note=text(body.note??'','Use note',500,{optional:true});
  return transaction(async client=>{
    const material=await client.query('SELECT id,name,unit,qty::float8 AS qty FROM inventory WHERE id=$1 FOR UPDATE',[itemId]);
    if(!material.rowCount)throw new ApiError(404,'Inventory item not found');
    if(material.rows[0].qty+0.00000001<qty)throw new ApiError(409,`Insufficient stock for ${material.rows[0].name}. Available ${material.rows[0].qty.toFixed(2)} ${material.rows[0].unit}.`);
    const consumed=await consumeLots(client,itemId,qty);
    const row={id:newId(),itemId,date:useDate,qty,note,costAmount:consumed.totalCost};
    await client.query('UPDATE inventory SET qty=qty-$1 WHERE id=$2',[qty,itemId]);
    await client.query('INSERT INTO inventory_uses(id,inventory_id,use_date,quantity,note,cost_amount) VALUES($1,$2,$3,$4,$5,$6)',[row.id,itemId,useDate,qty,note,consumed.totalCost]);
    for(const allocation of consumed.allocations){
      await client.query('INSERT INTO inventory_use_costs(inventory_use_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5)',[row.id,allocation.lotId,allocation.quantity,allocation.unitCost,allocation.totalCost]);
    }
    return row;
  });
}

async function deleteInventoryUse(useId) {
  return transaction(async client=>{
    const used=await client.query('SELECT inventory_id,quantity::float8 AS quantity FROM inventory_uses WHERE id=$1 FOR UPDATE',[id(useId)]);
    if(!used.rowCount)throw new ApiError(404,'Usage record not found');
    const row=used.rows[0];
    const costs=await client.query('SELECT lot_id,quantity::float8 AS quantity FROM inventory_use_costs WHERE inventory_use_id=$1',[useId]);
    for(const allocation of costs.rows){
      await client.query('UPDATE inventory_lots SET remaining_quantity=remaining_quantity+$1 WHERE id=$2',[allocation.quantity,allocation.lot_id]);
    }
    if(!costs.rowCount){
      const item=await client.query('SELECT prate::float8 AS prate FROM inventory WHERE id=$1',[row.inventory_id]);
      await client.query('INSERT INTO inventory_lots(id,inventory_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,CURRENT_DATE,$3,$3,$4,$5)',[newId(),row.inventory_id,row.quantity,item.rows[0]?.prate||0,'adjustment']);
    }
    await client.query('UPDATE inventory SET qty=qty+$1 WHERE id=$2',[row.quantity,row.inventory_id]);
    await client.query('DELETE FROM inventory_uses WHERE id=$1',[useId]);
  });
}

function validateInvoice(body) {
  if (!body || typeof body!=='object') throw new ApiError(400,'Invoice required');
  const no=text(body.no,'Invoice number',60);
  const customerId=id(body.customerId,'Customer ID');
  const dt=date(body.date);
  const paidAmt=money(number(body.paidAmt??0,'Amount paid',{max:1e10}));
  const notes=text(body.notes??'','Invoice notes',3000,{optional:true});
  const discount=money(number(body.discount??0,'Discount / Less',{max:1e10}));
  const items=list(body.items,'Invoice line items',80);
  if(!items.length) throw new ApiError(400,'Please add at least one line item');
  const lines=items.map(x=>({itemId:id(x.itemId,'Inventory item ID'),desc:text(x.desc??'','Line item description',500,{optional:true}),sqft:number(x.sqft,'Quantity',{min:0.0001,max:1e8,positive:true}),rate:number(x.rate,'Rate',{max:1e8})}));
  return {no,customerId,date:dt,paidAmt,discount,notes,items:lines};
}

async function saveInvoice(body,existingId=null) {
  const data=validateInvoice(body);
  return transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock(7712, 12)');
    const previous=existingId?await client.query('SELECT id,date FROM invoices WHERE id=$1 FOR UPDATE',[id(existingId)]):null;
    if(existingId&&!previous.rowCount)throw new ApiError(404,'Invoice not found');
    const oldLines=existingId?(await client.query('SELECT line_position,item_id,quantity::float8 AS qty,purchase_rate::float8 AS "purchaseRate" FROM invoice_items WHERE invoice_id=$1 ORDER BY line_position',[existingId])).rows:[];
    const materialIds=[...new Set([...data.items.map(x=>x.itemId),...oldLines.map(x=>x.item_id).filter(Boolean)])].sort();
    const materials=materialIds.length?(await client.query('SELECT id,company,name,unit,qty::float8 AS qty,prate::float8 AS prate FROM inventory WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[materialIds])).rows:[];
    const byId=new Map(materials.map(x=>[x.id,x]));
    for(const line of data.items)if(!byId.has(line.itemId))throw new ApiError(400,'An invoice item is no longer in inventory: '+line.itemId);

    // Restore this invoice's previous FIFO allocations before recalculating an edit.
    if(existingId){
      const oldCosts=await client.query('SELECT line_position,lot_id,quantity::float8 AS quantity FROM invoice_item_costs WHERE invoice_id=$1',[existingId]);
      const allocatedLines=new Set();
      for(const allocation of oldCosts.rows){
        allocatedLines.add(allocation.line_position);
        await client.query('UPDATE inventory_lots SET remaining_quantity=remaining_quantity+$1 WHERE id=$2',[allocation.quantity,allocation.lot_id]);
      }
      for(const old of oldLines){
        if(!old.item_id)continue;
        if(!allocatedLines.has(old.line_position)){
          // Legacy invoice from before FIFO: restore its recorded historical cost as a legacy lot.
          await client.query('INSERT INTO inventory_lots(id,inventory_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,$3,$4,$4,$5,$6)',
            [newId(),old.item_id,previous.rows[0].date,old.qty,old.purchaseRate||byId.get(old.item_id)?.prate||0,'adjustment']);
        }
        await client.query('UPDATE inventory SET qty=qty+$1 WHERE id=$2',[old.qty,old.item_id]);
      }
    }

    const availableById=new Map();
    for(const item of materials)availableById.set(item.id,Number(item.qty)+(existingId?oldLines.filter(l=>l.item_id===item.id).reduce((sum,l)=>sum+l.qty,0):0));
    const needed=new Map();
    for(const line of data.items)needed.set(line.itemId,(needed.get(line.itemId)||0)+line.sqft);
    for(const [itemId,qty] of needed){
      const material=byId.get(itemId);
      const available=availableById.get(itemId)||0;
      if(qty>available+0.00001)throw new ApiError(409,`Insufficient stock for ${material.name}. Available ${available.toFixed(2)} ${material.unit}.`);
    }

    const rows=data.items.map(line=>{
      const item=byId.get(line.itemId);
      return {...line,description:line.desc||item.company+' '+item.name,unit:item.unit,amount:money(line.sqft*line.rate)};
    });
    const subtotal=money(rows.reduce((acc,line)=>acc+line.amount,0));
    if(data.discount>subtotal)throw new ApiError(400,'Discount cannot exceed invoice subtotal');
    const total=money(subtotal-data.discount);
    if(total>1e10)throw new ApiError(400,'Invoice total exceeds allowed limit');
    if(data.paidAmt>total)throw new ApiError(400,'Amount paid cannot exceed invoice total');

    const invoiceId=existingId||newId();
    if(existingId){
      await client.query('UPDATE invoices SET no=$1,customer_id=$2,date=$3,total=$4,paid_amt=$5,notes=$6,discount=$7 WHERE id=$8',[data.no,data.customerId,data.date,total,data.paidAmt,data.notes,data.discount,invoiceId]);
      await client.query('DELETE FROM invoice_items WHERE invoice_id=$1',[invoiceId]);
    }else{
      await client.query('INSERT INTO invoices(id,no,customer_id,date,total,paid_amt,notes,discount) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[invoiceId,data.no,data.customerId,data.date,total,data.paidAmt,data.notes,data.discount]);
    }

    let totalCogs=0;
    for(let index=0;index<rows.length;index++){
      const line=rows[index];
      const consumed=await consumeLots(client,line.itemId,line.sqft);
      totalCogs+=consumed.totalCost;
      await client.query('UPDATE inventory SET qty=qty-$1 WHERE id=$2',[line.sqft,line.itemId]);
      await client.query('INSERT INTO invoice_items(invoice_id,line_position,item_id,description,quantity,unit,rate,purchase_rate,amount,cogs_amount) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [invoiceId,index,line.itemId,line.description,line.sqft,line.unit,line.rate,consumed.averageCost,line.amount,consumed.totalCost]);
      for(const allocation of consumed.allocations){
        await client.query('INSERT INTO invoice_item_costs(invoice_id,line_position,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5,$6)',
          [invoiceId,index,allocation.lotId,allocation.quantity,allocation.unitCost,allocation.totalCost]);
      }
    }
    return {id:invoiceId,total,cogsAmount:money(totalCogs),grossProfit:money(total-totalCogs)};
  });
}

async function deleteInvoice(invoiceId) {
  return transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock(7712, 12)');
    const invoice=await client.query('SELECT id,date FROM invoices WHERE id=$1 FOR UPDATE',[id(invoiceId)]);
    if(!invoice.rowCount)throw new ApiError(404,'Invoice not found');
    const lines=await client.query('SELECT line_position,item_id,quantity::float8 AS quantity,purchase_rate::float8 AS "purchaseRate" FROM invoice_items WHERE invoice_id=$1 ORDER BY line_position',[invoiceId]);
    const costs=await client.query('SELECT line_position,lot_id,quantity::float8 AS quantity FROM invoice_item_costs WHERE invoice_id=$1',[invoiceId]);
    const allocatedLines=new Set();
    for(const allocation of costs.rows){
      allocatedLines.add(allocation.line_position);
      await client.query('UPDATE inventory_lots SET remaining_quantity=remaining_quantity+$1 WHERE id=$2',[allocation.quantity,allocation.lot_id]);
    }
    for(const line of lines.rows){
      if(!line.item_id)continue;
      if(!allocatedLines.has(line.line_position)){
        await client.query('INSERT INTO inventory_lots(id,inventory_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,$3,$4,$4,$5,$6)',
          [newId(),line.item_id,invoice.rows[0].date,line.quantity,line.purchaseRate||0,'adjustment']);
      }
      await client.query('UPDATE inventory SET qty=qty+$1 WHERE id=$2',[line.quantity,line.item_id]);
    }
    await client.query('DELETE FROM invoices WHERE id=$1',[invoiceId]);
  });
}

async function createPayment(body) {
  const row={id:newId(),customerId:id(body.customerId,'Customer ID'),date:date(body.date),amount:money(number(body.amount,'Payment amount',{min:0.01,max:1e10,positive:true})),note:text(body.note??'','Note',500,{optional:true})};
  await query('INSERT INTO payments(id,customer_id,date,amount,note) VALUES($1,$2,$3,$4,$5)',Object.values(row));return row;
}
async function deletePayment(paymentId) {const r=await query('DELETE FROM payments WHERE id=$1',[id(paymentId)]);if(!r.rowCount)throw new ApiError(404,'Payment not found');}
async function createJob(body) {
  const invId=body.invId?id(body.invId,'Invoice ID'):null;
  const row={id:newId(),invId,desc:text(body.desc,'Job description',500),due:date(body.due,'Due date',true),status:'Pending'};
  await query('INSERT INTO jobs(id,invoice_id,description,due_date,status) VALUES($1,$2,$3,$4,$5)',Object.values(row));return row;
}
async function updateJobStatus(jobId,status) {
  choice(status,STATUSES,'Job status');const r=await query('UPDATE jobs SET status=$1 WHERE id=$2 RETURNING id',[status,id(jobId)]);
  if(!r.rowCount)throw new ApiError(404,'Job not found');
}
async function deleteJob(jobId) {const r=await query('DELETE FROM jobs WHERE id=$1',[id(jobId)]);if(!r.rowCount)throw new ApiError(404,'Job not found');}
async function createExpense(body) {
  const row={id:newId(),date:date(body.date),cat:text(body.cat,'Expense category',120),amount:money(number(body.amount,'Expense amount',{min:0.01,max:1e10,positive:true}))};
  await query('INSERT INTO expenses(id,date,category,amount) VALUES($1,$2,$3,$4)',Object.values(row));return row;
}
async function deleteExpense(expenseId) {const r=await query('DELETE FROM expenses WHERE id=$1',[id(expenseId)]);if(!r.rowCount)throw new ApiError(404,'Expense not found');}
async function createStaff(body) {
  const row={id:newId(),name:text(body.name,'Staff name',150),role:text(body.role??'','Role',150,{optional:true}),sal:money(number(body.sal,'Salary',{max:1e10}))};
  await query('INSERT INTO staff(id,name,role,salary) VALUES($1,$2,$3,$4)',Object.values(row));return row;
}
async function deleteStaff(staffId) {const r=await query('DELETE FROM staff WHERE id=$1',[id(staffId)]);if(!r.rowCount)throw new ApiError(404,'Staff not found');}
async function saveLedger(body,existingId=null) {
  const row={staffId:id(body.staffId,'Staff ID'),date:date(body.date),type:choice(body.type,LEDGER_TYPES,'Ledger entry type'),amount:money(number(body.amount,'Amount',{min:0.01,max:1e10,positive:true})),note:text(body.note??'','Note',500,{optional:true})};
  if(existingId) {
    const r=await query('UPDATE staff_ledger SET staff_id=$1,date=$2,type=$3,amount=$4,note=$5 WHERE id=$6 RETURNING id',[...Object.values(row),id(existingId)]);
    if(!r.rowCount)throw new ApiError(404,'Ledger entry not found');return {id:existingId,...row};
  }
  const result={id:newId(),...row};
  await query('INSERT INTO staff_ledger(id,staff_id,date,type,amount,note) VALUES($1,$2,$3,$4,$5,$6)',Object.values(result));
  return result;
}
async function deleteLedger(ledgerId) {const r=await query('DELETE FROM staff_ledger WHERE id=$1',[id(ledgerId)]);if(!r.rowCount)throw new ApiError(404,'Ledger entry not found');}

// One-time legacy import. Stock is already net of saved invoices in the old HTML app:
// never deduct it a second time during import. Only empty databases can be imported.
async function importLegacy(payload) {
  if (!payload || typeof payload!=='object' || Array.isArray(payload)) throw new ApiError(400,'Expected an exported FlexShop JSON object');
  const source=payload.data && typeof payload.data==='object'?payload.data:payload;
  const records={};
  for(const key of COLLECTIONS) records[key]=list(source[key]??[],'Import '+key,2500);
  const total=COLLECTIONS.reduce((sum,key)=>sum+records[key].length,0);
  if(total>5000)throw new ApiError(400,'Limit: 5,000 total records per import');
  return transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock(7712, 13)');
    const count=await client.query(`SELECT
      (SELECT COUNT(*) FROM customers)+(SELECT COUNT(*) FROM inventory)+
      (SELECT COUNT(*) FROM invoices)+(SELECT COUNT(*) FROM payments)+
      (SELECT COUNT(*) FROM jobs)+(SELECT COUNT(*) FROM expenses)+
      (SELECT COUNT(*) FROM staff)+(SELECT COUNT(*) FROM staff_ledger)+
      (SELECT COUNT(*) FROM inventory_uses)+(SELECT COUNT(*) FROM vendors)+
      (SELECT COUNT(*) FROM vendor_purchases)+(SELECT COUNT(*) FROM vendor_payments) AS count`);
    if(Number(count.rows[0].count)>0) throw new ApiError(409,'Import is allowed only into an empty database. Download a backup first.');
    const knownCustomers=new Set(),knownInventory=new Set(),knownInvoices=new Set(),knownStaff=new Set(),numbers=new Set();
    let nextCustomer=1;
    for(const c of records.customers) {
      const customerId=id(c.id),name=text(c.name,'Customer name',150);
      let code=typeof c.custId==='string' && /^C\d+$/.test(c.custId) && !numbers.has(c.custId)?c.custId:null;
      if(!code){while(numbers.has('C'+String(nextCustomer).padStart(4,'0')))nextCustomer++;code='C'+String(nextCustomer++).padStart(4,'0');}
      numbers.add(code);knownCustomers.add(customerId);
      await client.query('INSERT INTO customers(id,cust_id,name,phone,addr) VALUES($1,$2,$3,$4,$5)',[customerId,code,name,text(c.phone??'','Phone',80,{optional:true}),text(c.addr??'','Address',500,{optional:true})]);
    }
    const knownVendors=new Set();
    for(const v of records.vendors){
      const vendorId=id(v.id);
      await client.query('INSERT INTO vendors(id,name,phone,address,contact_person,notes) VALUES($1,$2,$3,$4,$5,$6)',[vendorId,text(v.name,'Vendor name',150),text(v.phone??'','Phone',80,{optional:true}),text(v.address??'','Address',500,{optional:true}),text(v.contactPerson??'','Contact person',150,{optional:true}),text(v.notes??'','Notes',1000,{optional:true})]);
      knownVendors.add(vendorId);
    }
    for(const p of records.inventory) {
      const itemId=id(p.id),type=TYPES.includes(p.type)?p.type:'roll';
      const unit=type==='roll'?'sqft':type==='ink'?'liter':text(p.unit??'pcs','Unit',25);
      const rollSize=number(p.rollSize??1,'Roll size',{min:0.0001,max:1e8,positive:true});
      const qty=Number(p.qty??p.sqft??0);
      if(!Number.isFinite(qty) || Math.abs(qty)>1e9)throw new ApiError(400,'Invalid inventory stock for '+itemId);
      knownInventory.add(itemId);
      const preferredVendorId=p.preferredVendorId&&knownVendors.has(p.preferredVendorId)?p.preferredVendorId:null;
      const prate=number(p.prate??0,'Purchase rate',{max:1e8});
      await client.query('INSERT INTO inventory(id,type,company,name,unit,roll_size,qty,prate,srate,preferred_vendor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [itemId,type,text(p.company??p.name??'Item','Company',120),text(p.name??'Item','Item name',150),unit,rollSize,qty,prate,number(p.srate??0,'Selling rate',{max:1e8}),preferredVendorId]);
      if(qty>0&&!records.inventoryLots.length)await client.query('INSERT INTO inventory_lots(id,inventory_id,vendor_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,$3,CURRENT_DATE,$4,$4,$5,$6)',[newId(),itemId,preferredVendorId,qty,prate,'opening']);
    }
    const knownPurchases=new Set();
    for(const purchase of records.vendorPurchases){
      const purchaseId=id(purchase.id);
      const vendorId=id(purchase.vendorId);
      const inventoryId=id(purchase.inventoryId);
      if(!knownVendors.has(vendorId)||!knownInventory.has(inventoryId))throw new ApiError(400,'Vendor purchase references a missing vendor or inventory item');
      const importedUnitCost=number(purchase.unitCost,'Unit cost',{max:1e8});
      const importedOther=money(number(purchase.otherExpenseAmount??0,'Other landed expenses',{max:1e10}));
      const importedLanded=Number((purchase.landedUnitCost??(importedUnitCost+importedOther/Number(purchase.quantity))).toFixed(4));
      await client.query('INSERT INTO vendor_purchases(id,vendor_id,inventory_id,purchase_date,quantity,unit,unit_cost,total_amount,note,other_expense_amount,landed_unit_cost,selling_rate) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',[
        purchaseId,vendorId,inventoryId,date(purchase.date),number(purchase.quantity,'Purchase quantity',{min:0.0001,max:1e8,positive:true}),text(purchase.unit??'pcs','Unit',25),importedUnitCost,money(number(purchase.total,'Purchase total',{max:1e10})),text(purchase.note??'','Purchase note',500,{optional:true}),importedOther,importedLanded,number(purchase.sellingRate??0,'Selling rate',{max:1e8})]);
      knownPurchases.add(purchaseId);
    }
    for(const payment of records.vendorPayments){
      const purchaseId=id(payment.purchaseId);
      const vendorId=id(payment.vendorId);
      if(!knownPurchases.has(purchaseId)||!knownVendors.has(vendorId))throw new ApiError(400,'Vendor payment references a missing purchase or vendor');
      await client.query('INSERT INTO vendor_payments(id,vendor_id,purchase_id,payment_date,amount,method,account_name,reference,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[
        id(payment.id),vendorId,purchaseId,date(payment.date),money(number(payment.amount,'Vendor payment',{min:0.01,max:1e10,positive:true})),choice(payment.method,PAYMENT_METHODS,'Payment method'),text(payment.accountName??'','Account name',120,{optional:true}),text(payment.reference??'','Reference',120,{optional:true}),text(payment.note??'','Payment note',500,{optional:true})]);
    }
    if(records.inventoryLots.length){
      for(const lot of records.inventoryLots){
        const inventoryId=id(lot.inventoryId);
        if(!knownInventory.has(inventoryId))throw new ApiError(400,'Inventory lot references a missing item');
        const vendorId=lot.vendorId&&knownVendors.has(lot.vendorId)?lot.vendorId:null;
        const purchaseId=lot.purchaseId&&knownPurchases.has(lot.purchaseId)?lot.purchaseId:null;
        await client.query('INSERT INTO inventory_lots(id,inventory_id,vendor_id,purchase_id,received_date,original_quantity,remaining_quantity,unit_cost,source) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[
          id(lot.id),inventoryId,vendorId,purchaseId,date(lot.date),number(lot.originalQuantity,'Original lot quantity',{max:1e9}),number(lot.remainingQuantity,'Remaining lot quantity',{max:1e9}),number(lot.unitCost,'Lot unit cost',{max:1e8}),choice(lot.source,['purchase','opening','adjustment'],'Lot source')]);
      }
    }
    for(const inv of records.invoices) {
      const invoiceId=id(inv.id),customerId=id(inv.customerId,'Invoice customer ID');
      if(!knownCustomers.has(customerId))throw new ApiError(400,'Invoice '+(inv.no||invoiceId)+' references a deleted/missing customer. Restore customer before importing.');
      const oldLines=list(inv.items,'Invoice items',80);if(!oldLines.length)throw new ApiError(400,'Invoice '+invoiceId+' has no lines');
      const lines=oldLines.map(line=>{
        const itemId=id(line.itemId,'Invoice item ID');
        if(!knownInventory.has(itemId))throw new ApiError(400,'Invoice '+invoiceId+' references a missing inventory item: '+itemId);
        const qty=number(line.sqft,'Item quantity',{min:0.0001,max:1e8,positive:true});
        const rate=number(line.rate??0,'Item rate',{max:1e8});
        return {itemId,qty,rate,amount:money(qty*rate),desc:text(line.desc??'Item','Description',500),unit:text(line.unit??'sqft','Unit',25),purchaseRate:number(line.purchaseRate??0,'Purchase rate',{max:1e8})};
      });
      const subtotal=money(lines.reduce((s,line)=>s+line.amount,0));
      const discount=money(number(inv.discount??0,'Discount / Less',{max:1e10}));
      if(discount>subtotal)throw new ApiError(400,'Imported discount exceeds invoice subtotal');
      const total=money(subtotal-discount);
      const paid=number(inv.paidAmt??0,'Paid amount',{max:1e10});
      if(paid>total)throw new ApiError(400,'Invoice '+invoiceId+' paid amount exceeds its total');
      await client.query('INSERT INTO invoices(id,no,customer_id,date,total,paid_amt,notes,discount) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[invoiceId,text(inv.no,'Invoice number',60),customerId,date(inv.date),total,paid,text(inv.notes??'','Invoice notes',3000,{optional:true}),discount]);
      knownInvoices.add(invoiceId);
      for(let i=0;i<lines.length;i++){
        const l=lines[i];await client.query('INSERT INTO invoice_items(invoice_id,line_position,item_id,description,quantity,unit,rate,purchase_rate,amount,cogs_amount) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[invoiceId,i,l.itemId,l.desc,l.qty,l.unit,l.rate,l.purchaseRate,l.amount,money(l.qty*l.purchaseRate)]);
      }
    }
    for(const cost of records.invoiceItemCosts){
      await client.query('INSERT INTO invoice_item_costs(invoice_id,line_position,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5,$6)',[
        id(cost.invoiceId),number(cost.linePosition,'Invoice line position',{max:1000}),id(cost.lotId),number(cost.quantity,'Cost quantity',{min:0.0001,max:1e8,positive:true}),number(cost.unitCost,'Cost rate',{max:1e8}),money(number(cost.totalCost,'Cost total',{max:1e10}))]);
    }
    // Existing backups already contain stock NET of any recorded manual usage.
    // Import usage history without subtracting the inventory again.
    for(const used of records.inventoryUses){
      const itemId=id(used.itemId,'Usage inventory ID');
      if(!knownInventory.has(itemId))throw new ApiError(400,'Usage references a missing inventory item');
      await client.query('INSERT INTO inventory_uses(id,inventory_id,use_date,quantity,note,cost_amount) VALUES($1,$2,$3,$4,$5,$6)',[
        id(used.id),itemId,date(used.date),number(used.qty,'Used quantity',{min:0.0001,max:1e8,positive:true}),text(used.note??'','Use note',500,{optional:true}),money(number(used.costAmount??0,'Use cost',{max:1e10}))]);
    }
    for(const cost of records.inventoryUseCosts){
      await client.query('INSERT INTO inventory_use_costs(inventory_use_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5)',[
        id(cost.inventoryUseId),id(cost.lotId),number(cost.quantity,'Use cost quantity',{min:0.0001,max:1e8,positive:true}),number(cost.unitCost,'Use unit cost',{max:1e8}),money(number(cost.totalCost,'Use total cost',{max:1e10}))]);
    }
    for(const p of records.payments) {
      if(!knownCustomers.has(p.customerId))throw new ApiError(400,'Payment references a missing customer');
      await client.query('INSERT INTO payments(id,customer_id,date,amount,note) VALUES($1,$2,$3,$4,$5)',[id(p.id),id(p.customerId),date(p.date),money(number(p.amount,'Payment amount',{min:0.01,max:1e10,positive:true})),text(p.note??'','Note',500,{optional:true})]);
    }
    for(const job of records.jobs) {
      const invId=job.invId && knownInvoices.has(job.invId)?job.invId:null;
      await client.query('INSERT INTO jobs(id,invoice_id,description,due_date,status) VALUES($1,$2,$3,$4,$5)',[id(job.id),invId,text(job.desc,'Job description',500),date(job.due,'Due date',true),choice(job.status??'Pending',STATUSES,'Job status')]);
    }
    for(const ex of records.expenses) {
      await client.query('INSERT INTO expenses(id,date,category,amount) VALUES($1,$2,$3,$4)',[id(ex.id),date(ex.date),text(ex.cat??'Misc','Category',120),money(number(ex.amount,'Expense amount',{max:1e10}))]);
    }
    for(const st of records.staff) {
      const staffId=id(st.id);knownStaff.add(staffId);
      await client.query('INSERT INTO staff(id,name,role,salary) VALUES($1,$2,$3,$4)',[staffId,text(st.name,'Staff name',150),text(st.role??'','Role',150,{optional:true}),money(number(st.sal??0,'Salary',{max:1e10}))]);
    }
    for(const ld of records.staffLedger) {
      if(!knownStaff.has(ld.staffId))throw new ApiError(400,'Staff loan entry references a missing staff member');
      await client.query('INSERT INTO staff_ledger(id,staff_id,date,type,amount,note) VALUES($1,$2,$3,$4,$5,$6)',[id(ld.id),id(ld.staffId),date(ld.date),choice(ld.type,LEDGER_TYPES,'Ledger type'),money(number(ld.amount,'Amount',{min:0.01,max:1e10,positive:true})),text(ld.note??'','Note',500,{optional:true})]);
    }
    return {imported:total};
  });
}
module.exports={pool,query,transaction,init,getData,hashPassword,checkPassword,createCustomer,deleteCustomer,
 createInventory,restockInventory,deleteInventory,setInventoryVendor,createInventoryUse,deleteInventoryUse,saveInvoice,deleteInvoice,createPayment,deletePayment,
 createVendor,deleteVendor,createVendorPurchase,createVendorPayment,deleteVendorPayment,
 createJob,updateJobStatus,deleteJob,createExpense,deleteExpense,createStaff,deleteStaff,
 saveLedger,deleteLedger,importLegacy};
