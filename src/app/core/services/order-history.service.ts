import { Injectable, signal } from '@angular/core';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { collection, doc, getDocsFromServer, getFirestore, onSnapshot, query, runTransaction, updateDoc, where } from 'firebase/firestore';
import { environment } from '../../../environments/environment';
import { canAdvanceOrderStatus, ORDER_STATUS_SEQUENCE } from './order-lifecycle';
import { nextReference, runReferenceTransaction } from './reference-number';

export type OrderStatus = 'New' | 'Confirmed' | 'Shipped' | 'Delivered' | 'Cancelled';

export interface OrderLineItem {
  productId?: string;
  name: string;
  size: string;
  quantity: number;
  price: number;
  slot?: number;
}

export interface OrderRecord {
  id: string;
  referenceNumber?: number;
  userId: string;
  customerName: string;
  customerEmail: string;
  placedAt: string;
  total: number;
  paymentMethod: string;
  phoneNumber?: string;
  deliveryAddress?: string;
  status: OrderStatus;
  stockAdjusted?: boolean;
  confirmationEmailSent?: boolean;
  confirmationEmailSentAt?: string;
  items: OrderLineItem[];
  requestId?: string;
  productIds?: string[];
  inventory?: Record<string, OrderLineItem>;
  totalCents?: number;
  lineTotals?: number[];
}

@Injectable({ providedIn: 'root' })
export class OrderHistoryService {
  readonly orders = signal<OrderRecord[]>([]);
  readonly allOrders = signal<OrderRecord[]>([]);
  readonly error = signal('');

  private readonly firebaseApp = getApps().length ? getApp() : initializeApp(environment.firebase);
  private readonly firestore = getFirestore(this.firebaseApp);
  private unsubscribeAllOrders?: () => void;
  private unsubscribeUserOrders?: () => void;
  private watchedUserId = '';

  async load(userId: string): Promise<void> {
    if (this.watchedUserId === userId && this.unsubscribeUserOrders) return;

    this.unsubscribeUserOrders?.();
    this.watchedUserId = userId;
    this.unsubscribeUserOrders = onSnapshot(query(collection(this.firestore, 'orders'), where('userId', '==', userId)), (snapshot) => {
      const orders = snapshot.docs.map((orderDoc) => ({ id: orderDoc.id, ...orderDoc.data() } as OrderRecord));
      orders.sort((a, b) => b.placedAt.localeCompare(a.placedAt));
      this.orders.set(orders.length > 0 ? orders : this.readLocalOrders(userId));
      this.error.set('');
    }, (error: unknown) => {
      this.orders.set(this.readLocalOrders(userId));
      this.error.set('Cloud sync is unavailable. Showing orders saved on this device.');
      console.error('Loading order history failed:', error);
    });
  }

  async loadAll(): Promise<void> {
    if (this.unsubscribeAllOrders) return;

    this.unsubscribeAllOrders = onSnapshot(collection(this.firestore, 'orders'), (snapshot) => {
      const orders = snapshot.docs.map((orderDoc) => ({ id: orderDoc.id, ...orderDoc.data() } as OrderRecord));
      orders.sort((a, b) => b.placedAt.localeCompare(a.placedAt));
      this.allOrders.set(orders);
      this.error.set('');
    }, (error: unknown) => {
      this.error.set('Could not load orders. Check Firestore setup and rules.');
      console.error('Loading all orders failed:', error);
    });
  }

  async updateStatus(orderId: string, status: OrderStatus): Promise<void> {
    if (!orderId || orderId.includes('/') || !ORDER_STATUS_SEQUENCE.includes(status)) throw new Error('Invalid order or status.');
    const catalog = await getDocsFromServer(collection(this.firestore, 'products'));
    const changes = await runTransaction(this.firestore, async (transaction) => {
      const ref = doc(this.firestore, 'orders', orderId);
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) throw new Error('Order not found.');
      const order = snapshot.data() as Omit<OrderRecord, 'id'>;
      if (order.status === status) return { status, stockAdjusted: order.stockAdjusted === true };
      if (!ORDER_STATUS_SEQUENCE.includes(order.status) || !canAdvanceOrderStatus(order.status, status)) {
        throw new Error('This order status transition is not allowed.');
      }
      const reserve = order.stockAdjusted !== true && status !== 'Cancelled';
      const restore = order.stockAdjusted === true && status === 'Cancelled';
      const changes: Partial<OrderRecord> = { status, stockAdjusted: status !== 'Cancelled' };
      if (reserve || restore) {
        const inventory: Record<string, number> = {};
        const items = order.items.map((item) => {
          const matches = catalog.docs.filter((product) => item.productId
            ? product.id === item.productId
            : product.data()['name'] === item.name && product.data()['size'] === item.size);
          if (matches.length !== 1 || !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
            throw new Error('An order product is missing, ambiguous, or invalid.');
          }
          const productId = matches[0].id;
          inventory[productId] = (inventory[productId] ?? 0) + item.quantity;
          return { ...item, productId };
        });
        const productIds = Object.keys(inventory);
        if (!productIds.length || productIds.length > 8) throw new Error('Orders support up to 8 distinct products.');
        const products = await Promise.all(productIds.map((id) => transaction.get(doc(this.firestore, 'products', id))));
        for (const product of products) {
          const stock: unknown = product.data()?.['stock'];
          const quantity = inventory[product.id];
          if (!product.exists() || typeof stock !== 'number' || !Number.isSafeInteger(stock) ||
              stock < 0 || !Number.isSafeInteger(quantity) || (reserve && stock < quantity)) {
            throw new Error(`Insufficient or unavailable stock for ${product.id}.`);
          }
          const nextStock = stock + (restore ? quantity : -quantity);
          if (!Number.isSafeInteger(nextStock)) throw new Error('Stock is too large.');
          transaction.update(product.ref, { stock: nextStock, inventoryOrderId: orderId, inventoryAction: status });
        }
        Object.assign(changes, { items, inventory: Object.fromEntries(items.map((item) => [item.productId, item])), productIds });
      }
      transaction.update(ref, changes);
      return changes;
    });
    this.allOrders.update((orders) => orders.map((order) => order.id === orderId ? { ...order, ...changes } : order));
    this.orders.update((orders) => orders.map((order) => order.id === orderId ? { ...order, ...changes } : order));
  }

  async markConfirmationEmailSent(orderId: string): Promise<void> {
    const changes: Partial<OrderRecord> = {
      confirmationEmailSent: true,
      confirmationEmailSentAt: new Date().toISOString()
    };
    await updateDoc(doc(this.firestore, 'orders', orderId), changes);
    this.allOrders.update((orders) => orders.map((order) => order.id === orderId ? { ...order, ...changes } : order));
  }

  async record(userId: string, customerName: string, customerEmail: string, order: Omit<OrderRecord, 'id' | 'userId' | 'customerName' | 'customerEmail' | 'placedAt' | 'status'>, requestId: string): Promise<OrderRecord> {
    try {
      if (!/^[a-zA-Z0-9-]{1,80}$/.test(requestId) || !userId || userId.includes('/')) throw new Error('Invalid order request.');
      if (order.paymentMethod !== 'cod') throw new Error('Only cash on delivery is available.');
      const details = {
        customerName: customerName.trim(), customerEmail: customerEmail.trim().toLowerCase(),
        phoneNumber: order.phoneNumber?.trim() ?? '', deliveryAddress: order.deliveryAddress?.trim() ?? ''
      };
      if (!details.customerName || details.customerName.length > 120 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.customerEmail) || details.customerEmail.length > 320 ||
          !details.phoneNumber || details.phoneNumber.length > 30 || !details.deliveryAddress || details.deliveryAddress.length > 1000) {
        throw new Error('Complete valid customer and delivery details.');
      }
      const quantities = new Map<string, number>();
      for (const item of order.items) {
        if (!item.productId || item.productId.includes('/') || item.productId.length > 200 ||
            !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) throw new Error('Invalid order item.');
        quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
      }
      const productIds = [...quantities.keys()];
      if (!productIds.length || productIds.length > 8 || order.items.length > 50) throw new Error('Orders support up to 8 distinct products.');
      const ref = doc(this.firestore, 'orders', `${userId}-${requestId}`);
      const counterRef = doc(this.firestore, 'reference-counters', 'orders');
      const created = await runReferenceTransaction(this.firestore, async (transaction, attempt) => {
        const existing = await transaction.get(ref);
        if (existing.exists()) return { ...existing.data(), id: existing.id } as OrderRecord;
        const products = await Promise.all(productIds.map((id) => transaction.get(doc(this.firestore, 'products', id))));
        const referenceNumber = await nextReference(transaction, this.firestore, 'orders', attempt);
        let totalCents = 0;
        const items = products.map((product, slot) => {
          const data = product.data();
          const quantity = quantities.get(product.id)!;
          if (!data || typeof data['name'] !== 'string' || typeof data['size'] !== 'string' ||
              typeof data['price'] !== 'number' || !Number.isFinite(data['price']) || data['price'] <= 0 ||
              !Number.isSafeInteger(data['stock']) || data['stock'] < quantity) {
            throw new Error('A product is unavailable in the requested quantity. Refresh your cart.');
          }
          const priceCents = Math.round(data['price'] * 100);
          totalCents += priceCents * quantity;
          return { productId: product.id, name: data['name'] as string, size: data['size'] as string, quantity, price: priceCents / 100, slot };
        });
        if (!Number.isSafeInteger(totalCents) || totalCents <= 0 ||
            !Number.isFinite(order.total) || Math.round(order.total * 100) !== totalCents) {
          throw new Error('Prices have changed. Refresh your cart before placing the order.');
        }
        const payload = {
          ...details, userId, requestId, referenceNumber,
          productIds, inventory: Object.fromEntries(items.map((item) => [item.productId, item])),
          lineTotals: Array.from({ length: 8 }, (_, slot) => items[slot]
            ? Math.round(items[slot].price * 100) * items[slot].quantity : 0),
          items, totalCents, total: totalCents / 100, paymentMethod: 'cod',
          placedAt: new Date().toISOString(), status: 'New' as const,
          stockAdjusted: true, confirmationEmailSent: false
        };
        products.forEach((product) => transaction.update(product.ref, {
          stock: product.data()!['stock'] - quantities.get(product.id)!, inventoryOrderId: ref.id, inventoryAction: 'New'
        }));
        transaction.set(counterRef, { value: referenceNumber, requestId });
        transaction.set(ref, payload);
        return { ...payload, id: ref.id };
      });
      if (!created.id || created.userId !== userId) throw new Error('Invalid order response.');
      this.orders.update((orders) => [created, ...orders.filter((existing) => existing.id !== created.id)].slice(0, 25));
      this.writeLocalOrders(userId, this.orders());
      this.error.set('');
      return created;
    } catch (error: unknown) {
      this.error.set('Could not confirm your order. Retry to check or save the same order.');
      throw error;
    }
  }

  clear(): void {
    this.orders.set([]);
    this.error.set('');
  }

  private localStorageKey(userId: string): string {
    return `makhanax-orders-${userId}`;
  }

  private readLocalOrders(userId: string): OrderRecord[] {
    try {
      const raw = localStorage.getItem(this.localStorageKey(userId));
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private writeLocalOrders(userId: string, orders: OrderRecord[]): void {
    try {
      localStorage.setItem(this.localStorageKey(userId), JSON.stringify(orders));
    } catch (error: unknown) {
      console.error('Saving orders to local storage failed:', error);
    }
  }

}
