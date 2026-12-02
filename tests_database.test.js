'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const Module=require('node:module');

// In-memory fake pg driver exercises transactional invoice logic without internet
// or any running PostgreSQL server. Real PostgreSQL integration still required.
const state={
 inventory:new Map([['mat-1',{id:'mat-1',company:'Brand',name:'Flex',unit:'sqft',qty:100,prate:10}]]),
 lots:new Map([['lot-1',{id:'lot-1',inventory_id:'mat-1',remaining:100,unitCost:10,received_date:'2026-01-01'}]]),
 invoices:new Map(),lines:new Map(),costs:new Map()
};
const snapshot=()=>({
 inventory:new Map([...state.inventory].map(([k,v])=>[k,{...v}])),
 lots:new Map([...state.lots].map(([k,v])=>[k,{...v}])),
 invoices:new Map([...state.invoices].map(([k,v])=>[k,{...v}])),
 lines:new Map([...state.lines].map(([k,v])=>[k,v.map(x=>({...x}))])),
 costs:new Map([...state.costs].map(([k,v])=>[k,v.map(x=>({...x}))]))
});
const restore=old=>{
 for(const name of ['inventory','lots','invoices','lines','costs'])state[name]=old[name];
};
class MockClient{
 async query(sql,p=[]){
  if(sql==='BEGIN'){this.before=snapshot();return {rows:[],rowCount:0};}
  if(sql==='ROLLBACK'){restore(this.before);return {rows:[],rowCount:0};}
  if(sql==='COMMIT'||sql.startsWith('SELECT pg_advisory_xact_lock'))return {rows:[],rowCount:0};
  if(sql.includes('FROM inventory WHERE id=ANY('))return {rows:p[0].filter(id=>state.inventory.has(id)).map(id=>({...state.inventory.get(id)})),rowCount:p[0].length};
  if(sql.startsWith('SELECT id,date FROM invoices WHERE id=')){
   const value=state.invoices.get(p[0]);return {rows:value?[value]:[],rowCount:value?1:0};
  }
  if(sql.startsWith('SELECT line_position,item_id,quantity::float8 AS qty,purchase_rate::float8 AS')){
   const rows=(state.lines.get(p[0])||[]).map((x,i)=>({line_position:x.position??i,item_id:x.item_id,qty:x.quantity,purchaseRate:x.purchaseRate}));return {rows,rowCount:rows.length};
  }
  if(sql.startsWith('SELECT line_position,item_id,quantity::float8 AS quantity,purchase_rate::float8 AS')){
   const rows=(state.lines.get(p[0])||[]).map((x,i)=>({line_position:x.position??i,item_id:x.item_id,quantity:x.quantity,purchaseRate:x.purchaseRate}));return {rows,rowCount:rows.length};
  }
  if(sql.startsWith('SELECT line_position,lot_id,quantity::float8 AS quantity FROM invoice_item_costs')){
   const rows=state.costs.get(p[0])||[];return {rows,rowCount:rows.length};
  }
  if(sql.startsWith('SELECT id,remaining_quantity::float8 AS remaining,unit_cost::float8 AS')){
   const rows=[...state.lots.values()].filter(x=>x.inventory_id===p[0]&&x.remaining>0).map(x=>({...x}));return {rows,rowCount:rows.length};
  }
  if(sql.startsWith('INSERT INTO invoices(')){
   state.invoices.set(p[0],{id:p[0],no:p[1],customerId:p[2],date:p[3],total:p[4],paidAmt:p[5],notes:p[6]||'',discount:p[7]||0});return {rowCount:1,rows:[]};
  }
  if(sql.startsWith('UPDATE invoices SET')){
   state.invoices.set(p[7],{id:p[7],no:p[0],customerId:p[1],date:p[2],total:p[3],paidAmt:p[4],notes:p[5]||'',discount:p[6]||0});return {rowCount:1,rows:[]};
  }
  if(sql.startsWith('DELETE FROM invoice_items')){state.lines.delete(p[0]);state.costs.delete(p[0]);return {rowCount:1,rows:[]};}
  if(sql.startsWith('UPDATE inventory_lots SET remaining_quantity=remaining_quantity+')){state.lots.get(p[1]).remaining+=Number(p[0]);return {rowCount:1,rows:[]};}
  if(sql.startsWith('UPDATE inventory_lots SET remaining_quantity=remaining_quantity-')){state.lots.get(p[1]).remaining-=Number(p[0]);return {rowCount:1,rows:[]};}
  if(sql.startsWith('INSERT INTO inventory_lots')){const [id,inventory_id,received_date,original,remaining,unitCost]=p;state.lots.set(id,{id,inventory_id,remaining:Number(remaining),unitCost:Number(unitCost),received_date});return {rowCount:1,rows:[]};}
  if(sql.startsWith('UPDATE inventory SET qty=qty+')){state.inventory.get(p[1]).qty+=Number(p[0]);return {rowCount:1,rows:[]};}
  if(sql.startsWith('UPDATE inventory SET qty=qty-')){state.inventory.get(p[1]).qty-=Number(p[0]);return {rowCount:1,rows:[]};}
  if(sql.startsWith('INSERT INTO invoice_items')){
   const [invoiceId,position,itemId,description,quantity,unit,rate,purchaseRate,amount,cogsAmount]=p;
   const rows=state.lines.get(invoiceId)||[];
   rows.push({item_id:itemId,description,quantity,unit,rate,purchaseRate,amount,cogsAmount,position});
   state.lines.set(invoiceId,rows);return {rowCount:1,rows:[]};
  }
  if(sql.startsWith('INSERT INTO invoice_item_costs')){
   const [invoiceId,linePosition,lotId,quantity,unitCost,totalCost]=p;
   const rows=state.costs.get(invoiceId)||[];
   rows.push({line_position:linePosition,lot_id:lotId,quantity:Number(quantity)});
   state.costs.set(invoiceId,rows);return {rowCount:1,rows:[]};
  }
  if(sql.startsWith('DELETE FROM invoices WHERE id=')){
   state.invoices.delete(p[0]);state.lines.delete(p[0]);state.costs.delete(p[0]);return {rowCount:1,rows:[]};
  }
  throw new Error('Unexpected SQL in fake pg: '+sql.slice(0,90));
 }
 release(){}
}
class MockPool{
 async connect(){return new MockClient();}
 on(){}
}
const original=Module._load;
Module._load=function(request,parent,isMain){
 if(request==='pg')return {Pool:MockPool};
 return original.apply(this,arguments);
};
process.env.DATABASE_URL='postgresql://test:test@localhost:5432/test';
const database=require('../db/database');
Module._load=original;
const form=(qty,paidAmt=0)=>({no:'INV-0001',customerId:'cust-1',date:'2026-11-04',paidAmt,notes:'Handle with care',
 items:[{itemId:'mat-1',desc:'Custom flex print',sqft:qty,rate:25}]});

function resetState(){
 state.inventory=new Map([['mat-1',{id:'mat-1',company:'Brand',name:'Flex',unit:'sqft',qty:100,prate:10}]]);
 state.lots=new Map([['lot-1',{id:'lot-1',inventory_id:'mat-1',remaining:100,unitCost:10,received_date:'2026-01-01'}]]);
 state.invoices=new Map();state.lines=new Map();state.costs=new Map();
}

test('new invoice updates material stock once, edits restore old stock, deletion restores it',async()=>{
 resetState();
 const created=await database.saveInvoice(form(10,125));
 assert.equal(created.total,250);
 assert.equal(state.inventory.get('mat-1').qty,90);
 assert.equal(state.lines.get(created.id)[0].purchaseRate,10);
 assert.equal(state.lines.get(created.id)[0].cogsAmount,100);
 assert.equal(state.lines.get(created.id)[0].description,'Custom flex print');
 assert.equal(state.invoices.get(created.id).notes,'Handle with care');
 const updated=await database.saveInvoice(form(20,125),created.id);
 assert.equal(updated.total,500);
 assert.equal(state.inventory.get('mat-1').qty,80,'edit must restore previously used 10 and subtract new 20');
 await database.deleteInvoice(created.id);
 assert.equal(state.inventory.get('mat-1').qty,100);
 assert.equal(state.invoices.size,0);
});
test('overselling rejects invoice without changing database state',async()=>{
 resetState();
 await assert.rejects(database.saveInvoice(form(101)),error=>error.status===409&&/Insufficient stock/.test(error.message));
 assert.equal(state.inventory.get('mat-1').qty,100);
 assert.equal(state.invoices.size,0);
});
test('cannot pay more than invoice total and cannot save negative item rates',async()=>{
 resetState();
 await assert.rejects(database.saveInvoice(form(2,51)),error=>error.status===400);
 await assert.rejects(database.saveInvoice({...form(1),items:[{itemId:'mat-1',sqft:1,rate:-1}]}),error=>error.status===400);
 assert.equal(state.inventory.get('mat-1').qty,100);
});
test('passwords are salted and only valid passwords compare',()=>{
 const hash=database.hashPassword('correct-horse-battery');
 assert.ok(hash.startsWith('scrypt$'));
 assert.equal(database.checkPassword('correct-horse-battery',hash),true);
 assert.equal(database.checkPassword('different',hash),false);
 assert.equal(database.checkPassword('irrelevant','not-a-valid-hash'),false);
});
