import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import '@angular/compiler';
import { initializeTestEnvironment, assertFails } from '@firebase/rules-unit-testing';
import { initializeApp, deleteApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInAnonymously } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getDoc, getFirestore, setDoc, updateDoc, writeBatch } from 'firebase/firestore';
import { OrderHistoryService } from '../src/app/core/services/order-history.service.ts';

await test('Spark orders enforce prices, atomic stock, access limits, and retry-safe status changes', async () => {
  const projectId = 'demo-makhanax';
  const env = await initializeTestEnvironment({
    projectId, firestore: { host: '127.0.0.1', port: 8081, rules: readFileSync('firestore.rules', 'utf8') },
  });
  const app = initializeApp({ projectId, apiKey: 'demo-key', authDomain: `${projectId}.firebaseapp.com` });
  const db = getFirestore(app);
  const mockUid = process.env.FIRESTORE_TEST_MOCK_UID;
  connectFirestoreEmulator(db, '127.0.0.1', 8081, mockUid
    ? { mockUserToken: { sub: mockUid, user_id: mockUid } } : undefined);
  let uid = mockUid;
  if (!uid) {
    const auth = getAuth(app);
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    uid = (await signInAnonymously(auth)).user.uid;
  }
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  const orders = new OrderHistoryService();
  const input = (items) => ({
    items: items.map(({ productId, quantity }) => ({ productId, quantity, name: 'Forged name', size: '250g', price: 1 })),
    total: items.reduce((sum, item) => sum + item.quantity * 200, 0),
    paymentMethod: 'cod', phoneNumber: '9876543210', deliveryAddress: 'Test address',
  });
  const place = (id, items) => orders.record(uid, 'Customer', 'customer@example.com', input(items), id);
  const stock = async (id) => (await getDoc(doc(db, 'products', id))).data().stock;
  const seedStock = async (id, amount) => env.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(ctx.firestore(), 'products', id), { stock: amount });
  });
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'reference-counters', 'orders'), { value: 0, requestId: '' });
      for (let index = 0; index < 9; index += 1) {
        await setDoc(doc(ctx.firestore(), 'products', `p${index}`), {
          name: `Product ${index}`, size: '250g', price: 200, stock: 100,
          category: 'normal', image: '', tone: 'cream', description: 'Inventory test',
        });
      }
    });
    const created = await place('one', [{ productId: 'p0', quantity: 1 }]);
    assert.equal(created.items[0].name, 'Product 0');
    assert.equal(created.total, 200);
    assert.equal(await stock('p0'), 99);
    assert.equal((await place('one', [{ productId: 'p0', quantity: 1 }])).id, created.id);
    assert.equal(await stock('p0'), 99);
    await assert.rejects(() => orders.record(uid, 'Customer', 'customer@example.com',
      { ...input([{ productId: 'p0', quantity: 1 }]), total: 1 }, 'wrong-price'));
    await assertFails(updateDoc(doc(db, 'products', 'p0'), { stock: 98 }));
    const { id: _id, ...payload } = created;
    const attemptForgery = async (requestId, changes, productChanges) => {
      const orderId = `${uid}-${requestId}`;
      const batch = writeBatch(db);
      const counterRef = doc(db, 'reference-counters', 'orders');
      const value = (await getDoc(counterRef)).data().value + 1;
      batch.set(counterRef, { value, requestId });
      batch.set(doc(db, 'orders', orderId), { ...payload, requestId, referenceNumber: value, ...changes });
      if (productChanges) batch.update(doc(db, 'products', 'p0'), {
        inventoryOrderId: orderId, inventoryAction: 'New', ...productChanges,
      });
      await assertFails(batch.commit());
      assert.equal(await stock('p0'), 99, 'failed orders must not change stock');
    };
    await attemptForgery('no-reservation', {});
    await attemptForgery('cheap-order', { total: 1, totalCents: 100 }, { stock: 98 });
    await attemptForgery('cheap-item', { items: [{ ...created.items[0], price: 1 }], total: 1, totalCents: 100 }, { stock: 98 });
    const cheapItem = { ...created.items[0], price: 1 };
    await attemptForgery('consistent-price-forgery', {
      items: [cheapItem], inventory: { p0: cheapItem }, total: 1, totalCents: 100,
      lineTotals: [100, 0, 0, 0, 0, 0, 0, 0],
    }, { stock: 98 });
    await assertFails(updateDoc(doc(db, 'products', 'p0'), {
      stock: 98, inventoryOrderId: created.id, inventoryAction: 'New',
    }));
    await attemptForgery('wrong-deduction', {}, { stock: 97 });
    await attemptForgery('metadata-tamper', {}, { stock: 98, price: 1 });
    await assertFails(getDoc(doc(env.authenticatedContext('other-user').firestore(), 'orders', created.id)));
    await assert.rejects(() => orders.updateStatus(created.id, 'Confirmed'));
    assert.equal((await getDoc(doc(db, 'orders', created.id))).data().status, 'New');

    const eightItems = Array.from({ length: 8 }, (_, index) => ({ productId: `p${index}`, quantity: 1 }));
    const eight = await place('eight', eightItems);
    assert.equal(eight.total, 1600, 'eight-product checkout must stay within actual rule access limits');
    await assert.rejects(() => place('nine', [...eightItems, { productId: 'p8', quantity: 1 }]), /8 distinct/);
    const duplicate = await place('duplicates', [{ productId: 'p1', quantity: 1 }, { productId: 'p1', quantity: 1 }]);
    assert.equal(duplicate.items.length, 1);
    assert.equal(duplicate.items[0].quantity, 2);

    await seedStock('p0', 100);
    const all = await place('all', [{ productId: 'p0', quantity: 100 }]);
    assert.equal(await stock('p0'), 0);
    assert.equal((await place('all', [{ productId: 'p0', quantity: 100 }])).id, all.id);
    await assert.rejects(() => place('sold-out', [{ productId: 'p0', quantity: 1 }]));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'customers', uid), { role: 'ADMIN' });
      for (const order of [created, eight, duplicate, all]) {
        await updateDoc(doc(ctx.firestore(), 'orders', order.id), { confirmationEmailSent: true });
      }
    });
    await Promise.all([orders.updateStatus(all.id, 'Confirmed'), orders.updateStatus(all.id, 'Confirmed')]);
    assert.equal(await stock('p0'), 0);
    await assertFails(updateDoc(doc(db, 'orders', all.id), { status: 'Cancelled', stockAdjusted: false }));
    await orders.updateStatus(all.id, 'Cancelled');
    await orders.updateStatus(all.id, 'Cancelled');
    assert.equal(await stock('p0'), 100);
    await assert.rejects(() => orders.updateStatus(all.id, 'Confirmed'));
    const beforeEightCancel = await Promise.all(eightItems.map((item) => stock(item.productId)));
    await orders.updateStatus(eight.id, 'Cancelled');
    assert.deepEqual(await Promise.all(eightItems.map((item) => stock(item.productId))),
      beforeEightCancel.map((amount) => amount + 1));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'customers', uid), { role: 'CUSTOMER' });
    });
    await seedStock('p0', 100);
    const concurrent = await Promise.allSettled([
      place('concurrent-a', [{ productId: 'p0', quantity: 60 }]),
      place('concurrent-b', [{ productId: 'p0', quantity: 60 }]),
    ]);
    assert.equal(concurrent.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(await stock('p0'), 40);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'customers', uid), { role: 'ADMIN' });
      await setDoc(doc(ctx.firestore(), 'orders', 'legacy'), {
        ...payload, status: 'New', stockAdjusted: false, confirmationEmailSent: true,
        items: [{ name: 'Product 0', size: '250g', quantity: 1, price: 200 }],
      });
    });
    await orders.updateStatus('legacy', 'Confirmed');
    await orders.updateStatus('legacy', 'Shipped');
    assert.equal(await stock('p0'), 39);
    await orders.updateStatus('legacy', 'Cancelled');
    assert.equal(await stock('p0'), 40);
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'orders', 'legacy-unavailable'), {
        ...payload, status: 'New', stockAdjusted: false, confirmationEmailSent: true,
        items: [{ productId: 'p0', name: 'Product 0', size: '250g', quantity: 41, price: 200 }],
      });
    });
    await assert.rejects(() => orders.updateStatus('legacy-unavailable', 'Confirmed'));
    assert.equal((await getDoc(doc(db, 'orders', 'legacy-unavailable'))).data().status, 'New');
    assert.equal(await stock('p0'), 40);
  } finally {
    await env.cleanup();
    await deleteApp(app);
  }
});
