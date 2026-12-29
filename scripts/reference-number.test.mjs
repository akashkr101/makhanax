import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import '@angular/compiler';
import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { initializeApp, deleteApp } from 'firebase/app';
import { connectFirestoreEmulator, doc, getDoc, getFirestore, setDoc, updateDoc, writeBatch } from 'firebase/firestore';
import { OrderHistoryService } from '../src/app/core/services/order-history.service.ts';
import { nextReference, runReferenceTransaction } from '../src/app/core/services/reference-number.ts';

await test('references are unique and immutable for concurrent customers and eight-product orders', async () => {
  const projectId = 'demo-makhanax';
  const env = await initializeTestEnvironment({
    projectId, firestore: { host: '127.0.0.1', port: 8081, rules: readFileSync('firestore.rules', 'utf8') },
  });
  const app = initializeApp({ projectId, apiKey: 'demo-key' });
  const db = getFirestore(app);
  const uid = 'reference-test-user';
  connectFirestoreEmulator(db, '127.0.0.1', 8081, { mockUserToken: { sub: uid, user_id: uid } });
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'reference-counters', 'orders'), { value: 0, requestId: '' });
      await setDoc(doc(ctx.firestore(), 'reference-counters', 'customers'), { value: 0 });
      for (let index = 0; index < 8; index += 1) {
        await setDoc(doc(ctx.firestore(), 'products', `p${index}`), {
          name: `Product ${index}`, size: '250g', price: 200, stock: 100,
          category: 'normal', image: '', tone: 'cream', description: 'Test',
        });
      }
    });
    const createCustomer = (customerDb, userId) => runReferenceTransaction(customerDb, async (transaction, attempt) => {
      const customer = doc(customerDb, 'customers', userId);
      const existing = await transaction.get(customer);
      if (existing.exists()) return existing.data().referenceNumber;
      const value = await nextReference(transaction, customerDb, 'customers', attempt);
      transaction.set(doc(customerDb, 'reference-counters', 'customers'), { value });
      transaction.set(customer, {
        displayName: 'Customer', email: '', phoneNumber: '', role: 'CUSTOMER',
        updatedAt: new Date().toISOString(), referenceNumber: value,
      });
      return value;
    });
    const other = env.authenticatedContext('other-customer').firestore();
    const customers = await Promise.all([createCustomer(db, uid), createCustomer(other, 'other-customer')]);
    assert.deepEqual([...customers].sort(), [1, 2]);
    assert.equal(await createCustomer(db, uid), customers[0]);
    await assertFails(updateDoc(doc(db, 'customers', uid), { referenceNumber: customers[1] }));
    await assertFails(updateDoc(doc(db, 'reference-counters', 'customers'), { value: 3 }));

    const orders = new OrderHistoryService();
    const items = Array.from({ length: 8 }, (_, index) => ({
      productId: `p${index}`, quantity: 1, name: '', size: '', price: 200,
    }));
    const input = { items, total: 1600, paymentMethod: 'cod', phoneNumber: '1234567890', deliveryAddress: 'Test address' };
    const place = (requestId) => orders.record(uid, 'Customer', 'customer@example.com', input, requestId);
    const result = await place('first');
    assert.equal(result.referenceNumber, 1);
    assert.equal((await place('first')).referenceNumber, 1);
    assert.equal((await getDoc(doc(db, 'products', 'p0'))).data().stock, 99);
    const concurrent = await Promise.all([place('second'), place('third')]);
    assert.deepEqual(concurrent.map((order) => order.referenceNumber).sort(), [2, 3]);
    await assertFails(updateDoc(doc(db, 'orders', result.id), { referenceNumber: 3 }));
    await assertFails(updateDoc(doc(db, 'reference-counters', 'orders'), { value: 4, requestId: 'missing' }));
    const batch = writeBatch(db);
    batch.set(doc(db, 'reference-counters', 'orders'), { value: 4, requestId: 'batch-a' });
    for (const [index, requestId] of ['batch-a', 'batch-b'].entries()) {
      const productId = `p${index}`;
      const item = { productId, name: `Product ${index}`, size: '250g', quantity: 1, price: 200, slot: 0 };
      const { id: _id, ...existing } = result;
      const orderId = `${uid}-${requestId}`;
      batch.set(doc(db, 'orders', orderId), {
        ...existing, requestId, referenceNumber: 4, productIds: [productId], inventory: { [productId]: item },
        items: [item], total: 200, totalCents: 20000, lineTotals: [20000, 0, 0, 0, 0, 0, 0, 0],
      });
      batch.update(doc(db, 'products', productId), {
        stock: (await getDoc(doc(db, 'products', productId))).data().stock - 1,
        inventoryOrderId: orderId, inventoryAction: 'New',
      });
    }
    await assertFails(batch.commit());
    assert.equal((await getDoc(doc(db, 'reference-counters', 'orders'))).data().value, 3);
    const otherOrder = await runReferenceTransaction(other, async (transaction, attempt) => {
      const requestId = 'other-order';
      const orderId = `other-customer-${requestId}`;
      const product = await transaction.get(doc(other, 'products', 'p0'));
      const referenceNumber = await nextReference(transaction, other, 'orders', attempt);
      const item = { productId: 'p0', name: 'Product 0', size: '250g', quantity: 1, price: 200, slot: 0 };
      const { id: _id, ...existing } = result;
      transaction.set(doc(other, 'orders', orderId), {
        ...existing, userId: 'other-customer', requestId, referenceNumber, productIds: ['p0'],
        inventory: { p0: item }, items: [item], total: 200, totalCents: 20000,
        lineTotals: [20000, 0, 0, 0, 0, 0, 0, 0],
      });
      transaction.update(product.ref, { stock: product.data().stock - 1, inventoryOrderId: orderId, inventoryAction: 'New' });
      transaction.set(doc(other, 'reference-counters', 'orders'), { value: referenceNumber, requestId });
      return referenceNumber;
    });
    assert.equal(otherOrder, 4);
  } finally {
    await env.cleanup();
    await deleteApp(app);
  }
});

await test('maintenance blocks client writes and migration is resumable and idempotent', async () => {
  const projectId = 'demo-makhanax';
  const env = await initializeTestEnvironment({
    projectId, firestore: { host: '127.0.0.1', port: 8081, rules: readFileSync('firestore.maintenance.rules', 'utf8') },
  });
  const migrate = (...args) => spawnSync(process.execPath, [
    'scripts/backfill-reference-numbers.mjs', '--project', projectId, ...args,
  ], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8081' },
  });
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'customers', 'admin'), { role: 'ADMIN', referenceNumber: 1 });
      await setDoc(doc(ctx.firestore(), 'customers', 'shopper'), { role: 'CUSTOMER' });
      await setDoc(doc(ctx.firestore(), 'reference-counters', 'customers'), { value: 1 });
      await setDoc(doc(ctx.firestore(), 'orders', 'old-order'), { userId: 'shopper' });
      await setDoc(doc(ctx.firestore(), 'products', 'p'), { stock: 5 });
    });
    const adminDb = env.authenticatedContext('admin').firestore();
    await assertFails(updateDoc(doc(adminDb, 'products', 'p'), { stock: 4 }));
    await assertFails(setDoc(doc(adminDb, 'orders', 'new-order'), { userId: 'admin' }));
    assert.equal(migrate('--apply').status, 1);
    assert.equal(migrate().status, 0);
    await env.withSecurityRulesDisabled(async (ctx) => {
      assert.equal((await getDoc(doc(ctx.firestore(), 'customers', 'shopper'))).data().referenceNumber, undefined);
    });
    const run = () => migrate('--apply', '--writes-paused-and-backup-verified');
    let result = run();
    assert.equal(result.status, 0, result.stderr);
    result = run();
    assert.equal(result.status, 0, result.stderr);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const admin = ctx.firestore();
      assert.equal((await getDoc(doc(admin, 'customers', 'admin'))).data().referenceNumber, 1);
      assert.equal((await getDoc(doc(admin, 'customers', 'shopper'))).data().referenceNumber, 2);
      assert.equal((await getDoc(doc(admin, 'orders', 'old-order'))).data().referenceNumber, 1);
      assert.equal((await getDoc(doc(admin, 'reference-counters', 'customers'))).data().value, 2);
      assert.equal((await getDoc(doc(admin, 'reference-counters', 'orders'))).data().value, 1);
      await updateDoc(doc(admin, 'customers', 'shopper'), { referenceNumber: 1 });
    });
    result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /duplicate reference/);
  } finally {
    await env.cleanup();
  }
});
