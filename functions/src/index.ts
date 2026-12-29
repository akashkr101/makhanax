import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { defineSecret, defineString } from 'firebase-functions/params';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import nodemailer from 'nodemailer';
import { CatalogProduct, priceCheckout, validateCheckoutRequest } from './order-validation.js';

initializeApp();

export const createOrder = onCall({ region: 'asia-south1', maxInstances: 10 }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in before placing an order.');
  let checkout;
  try {
    checkout = validateCheckoutRequest(request.data);
  } catch (error) {
    throw new HttpsError('invalid-argument', error instanceof Error ? error.message : 'Invalid order.');
  }
  const userId = request.auth.uid;
  const firestore = getFirestore();
  const orderRef = firestore.doc(`orders/${userId}-${checkout.requestId}`);
  return firestore.runTransaction(async (transaction) => {
    const existing = await transaction.get(orderRef);
    if (existing.exists) return { ...existing.data(), id: existing.id };
    const counterRef = firestore.doc('reference-counters/orders');
    const counter = await transaction.get(counterRef);
    const current: unknown = counter.data()?.['value'];
    if (!counter.exists || typeof current !== 'number' || !Number.isSafeInteger(current) ||
        current < 0 || current >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError('failed-precondition', 'Order numbering is not ready.');
    }
    const productIds = [...new Set(checkout.items.map((item) => item.productId))];
    const snapshots = await transaction.getAll(...productIds.map((id) => firestore.doc(`products/${id}`)));
    const catalog = snapshots.filter((snapshot) => snapshot.exists)
      .map((snapshot) => ({ ...snapshot.data(), id: snapshot.id } as CatalogProduct));
    let priced;
    try {
      priced = priceCheckout(checkout, catalog);
    } catch (error) {
      throw new HttpsError('failed-precondition', error instanceof Error ? error.message : 'Invalid catalog.');
    }
    const order = {
      ...priced,
      referenceNumber: current + 1,
      userId,
      customerName: checkout.customerName,
      customerEmail: checkout.customerEmail,
      phoneNumber: checkout.phoneNumber,
      deliveryAddress: checkout.deliveryAddress,
      paymentMethod: checkout.paymentMethod,
      placedAt: new Date().toISOString(),
      status: 'New',
      stockAdjusted: true,
      confirmationEmailSent: false
    };
    for (const item of priced.items) {
      const product = catalog.find((candidate) => candidate.id === item.productId)!;
      transaction.update(firestore.doc(`products/${item.productId}`), { stock: product.stock - item.quantity });
    }
    transaction.set(counterRef, { value: current + 1, requestId: checkout.requestId });
    transaction.create(orderRef, order);
    return { ...order, id: orderRef.id };
  });
});

const orderStatuses = ['New', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled'] as const;
type OrderStatus = typeof orderStatuses[number];

export const updateOrderStatus = onCall({ region: 'asia-south1', maxInstances: 10 }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in before updating an order.');
  const { orderId, status } = request.data ?? {};
  if (typeof orderId !== 'string' || !orderId || orderId.includes('/') ||
      !orderStatuses.includes(status)) {
    throw new HttpsError('invalid-argument', 'Invalid order or status.');
  }
  const firestore = getFirestore();
  return firestore.runTransaction(async (transaction) => {
    const admin = await transaction.get(firestore.doc(`customers/${request.auth!.uid}`));
    if (admin.data()?.['role'] !== 'ADMIN') throw new HttpsError('permission-denied', 'Admin access is required.');
    const orderRef = firestore.doc(`orders/${orderId}`);
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) throw new HttpsError('not-found', 'Order not found.');
    const order = snapshot.data()!;
    const currentStatus = order['status'] as OrderStatus;
    if (currentStatus === status) return { stockAdjusted: order['stockAdjusted'] === true };
    if (!orderStatuses.includes(currentStatus) || currentStatus === 'Delivered' || currentStatus === 'Cancelled' ||
        orderStatuses.indexOf(status) <= orderStatuses.indexOf(currentStatus)) {
      throw new HttpsError('failed-precondition', 'This order status transition is not allowed.');
    }
    const stockAdjusted = order['stockAdjusted'] === true;
    const reserveLegacyOrder = !stockAdjusted && status !== 'Cancelled';
    const restoreStock = stockAdjusted && status === 'Cancelled';
    const changes: { status: OrderStatus; stockAdjusted: boolean; items?: unknown[] } = {
      status, stockAdjusted: status !== 'Cancelled'
    };
    if (reserveLegacyOrder || restoreStock) {
      const quantities = new Map<string, number>();
      const items = order['items'];
      if (!Array.isArray(items) || !items.length) throw new HttpsError('failed-precondition', 'Order has no stock items.');
      const resolvedItems = [];
      for (const item of items) {
        if (!item || !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
          throw new HttpsError('failed-precondition', 'Order contains an invalid stock item.');
        }
        let productId: unknown = item.productId;
        if (!productId && typeof item.name === 'string' && typeof item.size === 'string') {
          const matches = await transaction.get(firestore.collection('products').where('name', '==', item.name));
          const candidates = matches.docs.filter((product) => product.data()['size'] === item.size);
          if (candidates.length !== 1) throw new HttpsError('failed-precondition', 'A legacy order product is missing or ambiguous.');
          productId = candidates[0].id;
        }
        if (typeof productId !== 'string' || !productId || productId.includes('/')) {
          throw new HttpsError('failed-precondition', 'Order contains an invalid product ID.');
        }
        const quantity = (quantities.get(productId) ?? 0) + item.quantity;
        if (!Number.isSafeInteger(quantity)) throw new HttpsError('failed-precondition', 'Order quantity is too large.');
        quantities.set(productId, quantity);
        resolvedItems.push({ ...item, productId });
      }
      const products = await transaction.getAll(...[...quantities.keys()].map((id) => firestore.doc(`products/${id}`)));
      for (const product of products) {
        const stock: unknown = product.data()?.['stock'];
        const quantity = quantities.get(product.id)!;
        if (!product.exists || typeof stock !== 'number' || !Number.isSafeInteger(stock) || stock < 0 ||
            (reserveLegacyOrder && stock < quantity) || !Number.isSafeInteger(stock + (restoreStock ? quantity : -quantity))) {
          throw new HttpsError('failed-precondition', `Insufficient or unavailable stock for ${product.id}.`);
        }
        transaction.update(product.ref, { stock: stock + (restoreStock ? quantity : -quantity) });
      }
      changes.items = resolvedItems;
    }
    transaction.update(orderRef, changes);
    return { stockAdjusted: changes.stockAdjusted };
  });
});

const smtpHost = defineString('SMTP_HOST');
const smtpPort = defineString('SMTP_PORT', { default: '587' });
const smtpUser = defineString('SMTP_USER');
const smtpFrom = defineString('SMTP_FROM');
const smtpPassword = defineSecret('SMTP_PASSWORD');

interface OrderLineItem {
  name: string;
  size: string;
  quantity: number;
  price: number;
}

interface OrderRecord {
  referenceNumber?: number;
  customerName?: string;
  customerEmail?: string;
  paymentMethod?: string;
  total?: number;
  status?: string;
  confirmationEmailSent?: boolean;
  items?: OrderLineItem[];
}

export const sendOrderConfirmationEmail = onDocumentUpdated({
  document: 'orders/{orderId}',
  region: 'asia-south1',
  cpu: 'gcf_gen1',
  secrets: [smtpPassword]
}, async (event) => {
  const before = event.data?.before.data() as OrderRecord | undefined;
  const after = event.data?.after.data() as OrderRecord | undefined;
  const orderId = event.params.orderId;

  if (!after || after.status !== 'Confirmed') return;
  if (before?.status === 'Confirmed' || after.confirmationEmailSent) return;
  if (!after.customerEmail) {
    logger.warn('Confirmed order has no customer email.', { orderId });
    return;
  }

  const transporter = nodemailer.createTransport({
    host: smtpHost.value(),
    port: Number(smtpPort.value()),
    secure: Number(smtpPort.value()) === 465,
    auth: {
      user: smtpUser.value(),
      pass: smtpPassword.value()
    }
  });

  await transporter.sendMail({
    from: smtpFrom.value(),
    to: after.customerEmail,
    subject: `MakhanaX order confirmed #${after.referenceNumber ?? orderId}`,
    text: buildTextEmail(orderId, after),
    html: buildHtmlEmail(orderId, after)
  });

  await getFirestore().doc(`orders/${orderId}`).set({
    confirmationEmailSent: true,
    confirmationEmailSentAt: new Date().toISOString()
  }, { merge: true });

  logger.info('Order confirmation email sent.', { orderId, to: after.customerEmail });
});

function buildTextEmail(orderId: string, order: OrderRecord): string {
  const itemLines = (order.items ?? []).map((item) => `${item.quantity} x ${item.name} (${item.size}) - ${formatPrice(item.price * item.quantity)}`);
  return [
    `Hi ${order.customerName || 'Customer'},`,
    '',
    'Your MakhanaX order has been confirmed.',
    '',
    ...itemLines,
    '',
    `Total: ${formatPrice(order.total ?? 0)}`,
    `Payment method: ${(order.paymentMethod ?? '').toUpperCase()}`,
    `Order ID: ${order.referenceNumber ?? orderId}`,
    '',
    'We will update you when your order is shipped.',
    '',
    'MakhanaX'
  ].join('\n');
}

function buildHtmlEmail(orderId: string, order: OrderRecord): string {
  const rows = (order.items ?? []).map((item) => `
    <tr>
      <td style="padding:10px 0;border-bottom:1px solid #eee;">${escapeHtml(item.name)}<br><small style="color:#666;">${escapeHtml(item.size)}</small></td>
      <td style="padding:10px 0;border-bottom:1px solid #eee;text-align:center;">${item.quantity}</td>
      <td style="padding:10px 0;border-bottom:1px solid #eee;text-align:right;">${formatPrice(item.price * item.quantity)}</td>
    </tr>`).join('');
  return `
    <div style="font-family:Arial,sans-serif;color:#1b1c17;line-height:1.5;max-width:620px;margin:0 auto;padding:24px;">
      <h1 style="margin:0 0 10px;font-size:28px;">Your MakhanaX order is confirmed.</h1>
      <p style="margin:0 0 20px;color:#555;">Hi ${escapeHtml(order.customerName || 'Customer')}, your order ID is <strong>#${escapeHtml(String(order.referenceNumber ?? orderId))}</strong>.</p>
      <table style="border-collapse:collapse;width:100%;margin:20px 0;">
        <thead><tr><th style="text-align:left;padding-bottom:8px;">Item</th><th style="padding-bottom:8px;">Qty</th><th style="text-align:right;padding-bottom:8px;">Amount</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="font-size:18px;margin:18px 0;"><strong>Total: ${formatPrice(order.total ?? 0)}</strong></p>
      <p style="margin:0;color:#555;">Payment method: ${escapeHtml((order.paymentMethod ?? '').toUpperCase())}</p>
      <p style="margin:24px 0 0;color:#555;">We will update you when your order is shipped.</p>
    </div>`;
}

function formatPrice(price: number): string {
  return `₹${price.toLocaleString('en-IN')}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character] ?? character));
}
