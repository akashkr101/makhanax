import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} from '@firebase/rules-unit-testing';
import { initializeApp, deleteApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInAnonymously } from 'firebase/auth';
import { connectFirestoreEmulator, deleteDoc, doc, getDoc, getFirestore, setDoc, updateDoc } from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions, httpsCallable } from 'firebase/functions';
import '@angular/compiler';
import { Injector, runInInjectionContext } from '@angular/core';
import { setTimeout as delay } from 'node:timers/promises';
import { CartService } from '../src/app/core/services/cart.service.ts';
import { ProductService } from '../src/app/core/services/product.service.ts';
import { PaymentService } from '../src/app/core/services/payment.service.ts';
import { PaymentGateway } from '../src/app/core/services/payment-gateway.ts';
import { verifyPaymentWebhook } from '../src/app/core/services/payment-verification.ts';
import { OrderHistoryService } from '../src/app/core/services/order-history.service.ts';

await test('Backend and frontend enforce authentication, trusted pricing, and retry-safe orders', async () => {
  const projectId = 'demo-makhanax';
  const testEnvironment = await initializeTestEnvironment({
    projectId,
    firestore: { host: '127.0.0.1', port: 8081, rules: readFileSync('firestore.rules', 'utf8') },
  });
  const app = initializeApp({
    projectId,
    apiKey: 'demo-key',
    authDomain: `${projectId}.firebaseapp.com`,
  });
  const auth = getAuth(app);
  connectFirestoreEmulator(getFirestore(app), '127.0.0.1', 8081);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const functions = getFunctions(app, 'asia-south1');
  connectFunctionsEmulator(functions, '127.0.0.1', 5001);
  const createOrder = httpsCallable(functions, 'createOrder');
  const checkout = {
    requestId: 'security-test',
    customerName: 'Test Customer',
    customerEmail: 'customer@example.com',
    phoneNumber: '9876543210',
    deliveryAddress: 'Test address',
    paymentMethod: 'cod',
    expectedTotal: 400,
    items: [{ productId: 'p1', quantity: 2 }],
  };

  try {
    await testEnvironment.clearFirestore();
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'reference-counters', 'orders'), { value: 0, requestId: '' });
      await setDoc(doc(context.firestore(), 'products', 'p1'), {
        name: 'Makhana',
        size: '250g',
        price: 200,
        stock: 10,
        category: 'normal', image: '', tone: 'cream', description: 'Test product',
      });
    });
    await assert.rejects(
      () => createOrder(checkout),
      (error) => error.code === 'functions/unauthenticated',
    );
    const credential = await signInAnonymously(auth);
    const uid = credential.user.uid;
    assert.ok(
      process.env.FIRESTORE_EMULATOR_HOST,
      'Backend coverage must use the Firestore emulator.',
    );
    process.env.GCLOUD_PROJECT = projectId;
    process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });
    const { createOrder: orderHandler, updateOrderStatus: statusHandler } = await import('../functions/src/index.ts');
    await assert.rejects(
      () => orderHandler.run({ data: checkout }),
      (error) => error.code === 'unauthenticated',
    );
    const handlerRequest = {
      data: { ...checkout, requestId: 'handler-test' },
      auth: { uid, token: {} },
    };
    await assert.rejects(
      () =>
        orderHandler.run({ ...handlerRequest, data: { ...handlerRequest.data, expectedTotal: 1 } }),
      (error) => error.code === 'failed-precondition',
    );
    await assert.rejects(
      () => orderHandler.run({ ...handlerRequest, data: null }),
      (error) => error.code === 'invalid-argument',
    );
    const handlerOrder = await orderHandler.run(handlerRequest);
    assert.equal(handlerOrder.total, 400);
    assert.equal((await orderHandler.run(handlerRequest)).id, handlerOrder.id);
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      assert.equal((await getDoc(doc(context.firestore(), 'products', 'p1'))).data().stock, 8);
    });
    const customerDb = testEnvironment.authenticatedContext(uid).firestore();
    await assertFails(
      setDoc(doc(customerDb, 'orders', 'forged'), { userId: uid, total: 1, status: 'New' }),
    );
    await assert.rejects(
      () => createOrder({ ...checkout, expectedTotal: 1 }),
      (error) => error.code === 'functions/failed-precondition',
    );
    await assert.rejects(
      () => createOrder({ ...checkout, paymentMethod: 'card' }),
      (error) => error.code === 'functions/invalid-argument',
    );
    await assert.rejects(
      () =>
        createOrder({
          ...checkout,
          items: [
            { productId: 'p1', quantity: 6 },
            { productId: 'p1', quantity: 6 },
          ],
        }),
      (error) => error.code === 'functions/failed-precondition',
    );

    const result = await createOrder({
      ...checkout,
      status: 'Confirmed',
      confirmationEmailSent: true,
    });
    assert.equal(result.data.userId, uid);
    assert.equal(result.data.total, 400);
    assert.equal(result.data.items[0].price, 200);
    assert.equal(result.data.status, 'New');
    assert.equal(result.data.confirmationEmailSent, false);
    const retried = await createOrder(checkout);
    assert.equal(retried.data.id, result.data.id);
    await assertSucceeds(getDoc(doc(customerDb, 'orders', result.data.id)));
    const otherDb = testEnvironment.authenticatedContext('other-user').firestore();
    await assertFails(getDoc(doc(otherDb, 'orders', result.data.id)));
    await assertFails(
      setDoc(doc(customerDb, 'orders', result.data.id), { total: 1 }, { merge: true }),
    );
    await assertFails(
      setDoc(doc(customerDb, 'customers', uid), {
        displayName: 'Test',
        email: 'customer@example.com',
        phoneNumber: '9876543210',
        role: 'ADMIN',
        updatedAt: new Date().toISOString(),
      }),
    );
    const payment = new PaymentService();
    assert.equal(
      (
        await PaymentGateway.createOrder({
          amount: 400,
          currency: 'INR',
          orderId: 'test',
          customerName: 'Test',
          customerEmail: 'test@example.com',
        })
      ).success,
      false,
    );
    assert.equal(
      PaymentGateway.verifyPayment({
        razorpay_order_id: 'fake',
        razorpay_payment_id: 'fake',
        razorpay_signature: 'fake',
      }),
      false,
    );
    assert.equal(verifyPaymentWebhook({ event: 'payment.captured' }, 'demo-webhook-secret'), false);
    const cod = await payment.processPayment(400, { method: 'cod' }, 'test-order');
    assert.equal(cod.success, true);
    assert.equal(cod.transactionId, '');
    for (const method of ['upi', 'card', 'netbanking']) {
      assert.equal((await payment.processPayment(400, { method }, 'test-order')).success, false);
    }
    assert.equal(
      (await payment.processPayment(NaN, { method: 'cod' }, 'test-order')).success,
      false,
    );
    const orders = new OrderHistoryService();
    assert.equal(orders.firebaseApp.options.projectId, projectId);
    const orderInput = {
      total: 1,
      paymentMethod: 'cod',
      phoneNumber: checkout.phoneNumber,
      deliveryAddress: checkout.deliveryAddress,
      items: [{ productId: 'p1', name: 'Fake name', size: '250g', quantity: 2, price: 0.5 }],
    };
    await assert.rejects(() =>
      orders.record(uid, checkout.customerName, checkout.customerEmail, orderInput, 'service-test'),
    );
    assert.equal(orders.orders().length, 0);
    assert.ok(orders.error());
    const saved = new Map();
    globalThis.localStorage = {
      setItem: (key, value) => saved.set(key, value),
      getItem: (key) => saved.get(key) ?? null,
    };
    const confirmed = await orders.record(
      uid,
      checkout.customerName,
      checkout.customerEmail,
      { ...orderInput, total: 400 },
      'service-test',
    );
    assert.equal(confirmed.total, 400);
    assert.equal(confirmed.items[0].name, 'Makhana');
    assert.equal(orders.orders().length, 1);
    await orders.record(
      uid,
      checkout.customerName,
      checkout.customerEmail,
      { ...orderInput, total: 400 },
      'service-test',
    );
    assert.equal(orders.orders().length, 1);
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'customers', uid), { role: 'ADMIN' });
      await setDoc(doc(context.firestore(), 'products', 'stock-test'), {
        name: 'Stock Test', size: '250g', price: 200, stock: 100,
        category: 'normal', image: '', tone: 'cream', description: 'Inventory test',
      });
    });
    const stockRef = doc(customerDb, 'products', 'stock-test');
    const stockRequest = (requestId, quantity) => ({
      auth: { uid, token: {} },
      data: { ...checkout, requestId, expectedTotal: quantity * 200, items: [{ productId: 'stock-test', quantity }] },
    });
    const updateStatus = (orderId, status) => statusHandler.run({ auth: { uid, token: {} }, data: { orderId, status } });
    const onePack = await orderHandler.run(stockRequest('one-pack', 1));
    await updateDoc(doc(customerDb, 'orders', onePack.id), { confirmationEmailSent: true });
    assert.equal((await getDoc(stockRef)).data().stock, 99);
    await Promise.all([updateStatus(onePack.id, 'Confirmed'), updateStatus(onePack.id, 'Confirmed')]);
    assert.equal((await getDoc(stockRef)).data().stock, 99, 'confirmation must not deduct reserved stock again');
    await updateStatus(onePack.id, 'Cancelled');
    await updateStatus(onePack.id, 'Cancelled');
    assert.equal((await getDoc(stockRef)).data().stock, 100, 'cancellation must restore stock exactly once');
    await assert.rejects(() => updateStatus(onePack.id, 'Confirmed'));
    const fullStock = await orderHandler.run(stockRequest('all-packs', 100));
    await updateDoc(doc(customerDb, 'orders', fullStock.id), { confirmationEmailSent: true });
    assert.equal((await getDoc(stockRef)).data().stock, 0);
    assert.equal((await orderHandler.run(stockRequest('all-packs', 100))).id, fullStock.id);
    await assert.rejects(() => orderHandler.run(stockRequest('sold-out', 1)));
    await updateStatus(fullStock.id, 'Confirmed');
    assert.equal((await getDoc(stockRef)).data().stock, 0);
    await updateStatus(fullStock.id, 'Cancelled');
    const concurrent = await Promise.allSettled([
      orderHandler.run(stockRequest('concurrent-a', 60)),
      orderHandler.run(stockRequest('concurrent-b', 60)),
    ]);
    assert.equal(concurrent.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal((await getDoc(stockRef)).data().stock, 40);
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'orders', 'legacy-order'), {
        ...onePack, status: 'New', stockAdjusted: false, confirmationEmailSent: true,
        items: [{ name: 'Stock Test', size: '250g', quantity: 1, price: 200 }],
      });
    });
    await updateStatus('legacy-order', 'Confirmed');
    await updateStatus('legacy-order', 'Shipped');
    assert.equal((await getDoc(doc(customerDb, 'orders', 'legacy-order'))).data().items[0].productId, 'stock-test');
    assert.equal((await getDoc(stockRef)).data().stock, 39, 'legacy orders must reserve only once');
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'orders', 'unavailable-legacy-order'), {
        ...onePack, status: 'New', stockAdjusted: false, confirmationEmailSent: true,
        items: [
          { productId: 'p1', quantity: 1 },
          { productId: 'stock-test', quantity: 40 },
        ],
      });
    });
    const previousStock = (await getDoc(doc(customerDb, 'products', 'p1'))).data().stock;
    await assert.rejects(() => updateStatus('unavailable-legacy-order', 'Confirmed'),
      (error) => error.code === 'failed-precondition');
    assert.equal((await getDoc(doc(customerDb, 'orders', 'unavailable-legacy-order'))).data().status, 'New');
    assert.equal((await getDoc(doc(customerDb, 'products', 'p1'))).data().stock, previousStock);
    assert.equal((await getDoc(stockRef)).data().stock, 39);
    await assert.rejects(() => statusHandler.run({
      auth: { uid: 'other-user', token: {} }, data: { orderId: 'legacy-order', status: 'Delivered' },
    }), (error) => error.code === 'permission-denied');
    await assertFails(updateDoc(doc(otherDb, 'orders', 'legacy-order'), { status: 'Delivered' }));

    const products = new ProductService();
    const injector = Injector.create({ providers: [{ provide: ProductService, useValue: products }] });
    const cart = runInInjectionContext(injector, () => new CartService());
    const waitFor = async (predicate) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (predicate()) return;
        await delay(50);
      }
      assert.fail('Live inventory did not update within five seconds.');
    };
    try {
      await products.load();
      const current = products.getProductById('stock-test');
      assert.equal(cart.add(current), true);
      await updateDoc(stockRef, { stock: 0 });
      await waitFor(() => products.getProductById('stock-test')?.stock === 0);
      assert.equal(cart.items()[0].product.stock, 0);
      assert.match(cart.stockError(), /out of stock/);
      assert.equal(cart.add(current), false, 'a stale product reference must not allow adding sold-out stock');
      await updateDoc(stockRef, { stock: 100 });
      await waitFor(() => products.getProductById('stock-test')?.stock === 100);
      assert.equal(cart.stockError(), '');
      cart.setQuantity('stock-test', 100);
      await updateDoc(stockRef, { stock: 10 });
      await waitFor(() => cart.items()[0].product.stock === 10);
      assert.match(cart.stockError(), /only has 10/);
      cart.setQuantity('stock-test', 10);
      assert.equal(cart.stockError(), '');
      await deleteDoc(stockRef);
      await waitFor(() => !products.getProductById('stock-test'));
      assert.ok(cart.stockError(), 'removing a product must invalidate existing cart items');
      const defaultProduct = products.products()[0];
      await products.ensureDefaultProducts();
      await products.setStock(defaultProduct.id, 100);
      await products.ensureDefaultProducts();
      assert.equal((await getDoc(doc(customerDb, 'products', defaultProduct.id))).data().stock, 100,
        'opening admin must not overwrite stock on existing products');
      await updateDoc(doc(customerDb, 'products', defaultProduct.id), { stock: 99 });
      await products.updateProduct(defaultProduct.id, { name: 'Updated name', stock: 100 }, 100);
      assert.equal((await getDoc(doc(customerDb, 'products', defaultProduct.id))).data().stock, 99,
        'saving product metadata must preserve stock consumed after opening the editor');
      await assert.rejects(() => products.updateProduct(defaultProduct.id, { stock: 200 }, 100),
        /Stock changed while editing/);
    } finally {
      products.ngOnDestroy();
      injector.destroy();
    }
    console.log('Backend authentication, pricing, idempotency, and Firestore rules checks passed.');
  } finally {
    await testEnvironment.cleanup();
    await deleteApp(app);
  }
});
