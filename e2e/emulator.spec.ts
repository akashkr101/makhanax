import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, deleteUser, getAuth, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';

test('email login and checkout persist an order and reserve stock in the emulators', async ({ page }) => {
  test.setTimeout(90_000);
  const projectId = 'demo-makhanax';
  const suffix = randomUUID();
  const email = `shopper-${suffix}@example.test`;
  const password = 'emulator-only-password';
  const productId = `emulator-${suffix}`;
  const productName = `Emulator snack ${suffix}`;
  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: { host: '127.0.0.1', port: 8081 },
  });
  const app = initializeApp({ projectId, apiKey: 'emulator-only' }, `emulator-${suffix}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });

  try {
    const { user } = await createUserWithEmailAndPassword(auth, email, password);
    const uid = user.uid;
    await signOut(auth);
    try {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await setDoc(doc(db, 'reference-counters', 'orders'), { value: 0, requestId: '' });
        await setDoc(doc(db, 'customers', uid), {
          displayName: '', email, phoneNumber: '', role: 'CUSTOMER', referenceNumber: 1,
        });
        await setDoc(doc(db, 'products', productId), {
          name: productName, category: 'normal', size: '250g', price: 299,
          image: '', tone: 'cream', description: 'Emulator-only product', stock: 2,
        });
      });

      await page.route('**/*', async (route) => {
        const host = new URL(route.request().url()).hostname;
        if (host === '127.0.0.1' || host === 'localhost') await route.continue();
        else await route.abort();
      });
      await page.goto('/');
      await page.getByRole('button', { name: /login/i }).first().click();
      await page.getByRole('button', { name: 'Use email and password' }).click();
      const login = page.getByRole('dialog', { name: /Welcome\s+back/ });
      await login.getByLabel('Email address', { exact: true }).fill(email);
      await login.getByLabel('Password', { exact: true }).fill(password);
      await login.getByRole('button', { name: /^Sign in/ }).click();
      await expect(page.getByRole('button', { name: 'Open your profile' })).toBeVisible();
      await expect(page.locator('.login-notice-backdrop')).toBeHidden();

      const card = page.locator('.catalog-card').filter({ hasText: productName });
      await card.getByRole('button', { name: /Add .* to cart/ }).click();
      await page.locator('button.cart-link').click();
      await page.getByRole('button', { name: /Proceed to checkout/ }).click();
      await page.getByLabel('Full name').fill('Emulator Shopper');
      await page.getByLabel('Email for order confirmation').fill(email);
      await page.getByLabel('Mobile number').fill('9876543210');
      await page.getByLabel('Delivery address').fill('Emulator-only address');
      await page.getByRole('button', { name: /Place order/ }).click();
      await expect(page.getByText('Order received.')).toBeVisible();

      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        const orders = await getDocs(query(collection(db, 'orders'), where('userId', '==', uid)));
        expect(orders.size).toBe(1);
        const order = orders.docs[0].data();
        expect(order['total']).toBe(299);
        expect(order['items'][0]['productId']).toBe(productId);
        expect(order['paymentMethod']).toBe('cod');
        expect(order['referenceNumber']).toBe(1);
        expect((await getDoc(doc(db, 'products', productId))).data()?.['stock']).toBe(1);
      });
    } finally {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        for (const name of ['orders', 'notifications']) {
          const documents = await getDocs(query(collection(db, name), where('userId', '==', uid)));
          await Promise.all(documents.docs.map((entry) => deleteDoc(entry.ref)));
        }
        await deleteDoc(doc(db, 'customers', uid));
        await deleteDoc(doc(db, 'products', productId));
      });
      await signInWithEmailAndPassword(auth, email, password);
      if (auth.currentUser) await deleteUser(auth.currentUser);
    }
  } finally {
    await testEnv.cleanup();
    await deleteApp(app);
  }
});
