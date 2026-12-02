'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const appFile=path.join(__dirname,'../public/app.js');
const context=vm.createContext({
 document:{getElementById:()=>({textContent:'test@example.com'})},
 console,Date,Intl,Map,Set,URL,Math,Number,String,Array,JSON
});
const source=fs.readFileSync(appFile,'utf8').replace(/\bstartup\(\);\s*$/,'');
vm.runInContext(source,context,{filename:appFile});

test('untrusted customer names, phones and expense labels are HTML-escaped',()=>{
 vm.runInContext(`DB.customers=[{id:'c1',custId:'C0001',name:'<img src=x onerror=alert(1)>',phone:'" onfocus="malicious',addr:'<script>x</script>'}];
 DB.expenses=[{id:'ex',date:'2026-11-04',cat:'<svg onload=alert(1)>',amount:5}];`,context);
 const customerHtml=vm.runInContext('viewCustomers()',context);
 const reportHtml=vm.runInContext('viewReports()',context);
 assert.ok(customerHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
 assert.ok(!customerHtml.includes('<img src=x onerror'));
 assert.ok(customerHtml.includes('&quot; onfocus=&quot;malicious'));
 assert.ok(reportHtml.includes('&lt;svg onload=alert(1)&gt;'));
});
test('opening and clearing invoice draft does not mutate stock in browser',()=>{
 vm.runInContext("DB.inventory=[{id:'mat',type:'roll',company:'A',name:'B',unit:'sqft',qty:100,rollSize:100,prate:1,srate:2}];draftItems=[];clearInvoiceDraft();",context);
 assert.equal(vm.runInContext('DB.inventory[0].qty',context),100);
});

test('vendor purchase screen exposes vendor, purchase and payment workflows',()=>{
 vm.runInContext(`
  DB.vendors=[{id:'v1',name:'Paper Supplier',phone:'03001234567',address:'Main Road',contactPerson:'Ali'}];
  DB.inventory=[{id:'i1',company:'FlexCo',name:'Flex Roll',unit:'sqft',qty:100,prate:12,srate:20,preferredVendorId:'v1'}];
  DB.vendorPurchases=[{id:'p1',vendorId:'v1',inventoryId:'i1',date:'2026-12-02',quantity:100,unit:'sqft',unitCost:12,total:1200,paidAmount:500,balance:700}];
  DB.vendorPayments=[{id:'vp1',vendorId:'v1',purchaseId:'p1',date:'2026-12-02',amount:500,method:'cash'}];
 `,context);
 const html=vm.runInContext('viewVendors()',context);
 assert.ok(html.includes('Paper Supplier'));
 assert.ok(html.includes('Pay Vendor / Record Payment'));
 assert.ok(html.includes('Receive Stock')===false);
 assert.ok(html.includes('Outstanding Payables'));
});

test('gross profit uses FIFO cost of goods sold, not full vendor cash payments',()=>{
 vm.runInContext(`
  DB.invoices=[{total:1000,items:[{sqft:10,cogsAmount:400}]}];
  DB.vendorPayments=[{amount:900}];
  DB.vendorPurchases=[{total:1500,balance:600}];
  DB.expenses=[];DB.staff=[];DB.inventoryUses=[];
 `,context);
 assert.equal(vm.runInContext('grossProfitTotal()',context),600);
 assert.equal(vm.runInContext('vendorPaymentTotal()',context),900);
});
