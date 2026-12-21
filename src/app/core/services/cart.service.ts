import { computed, inject, Injectable, signal } from '@angular/core';
import { CartItem, Product } from '../../models/product';
import { ProductService } from './product.service';
import { validateOrderItems } from './order-validation';

@Injectable({ providedIn: 'root' })
export class CartService {
  private readonly productService = inject(ProductService);
  private readonly state = signal<CartItem[]>([]);
  private readonly discountCode = signal('');
  private readonly discountPercentage = signal(0);
  
  readonly items = computed(() => {
    const products = new Map(this.productService.products().map((product) => [product.id, product]));
    return this.state().map((item) => ({
      ...item,
      product: products.get(item.product.id) ?? { ...item.product, stock: 0 }
    }));
  });
  readonly stockError = computed(() => {
    if (!this.state().length) return 'Cart is empty.';
    if (!this.productService.loaded()) return 'Checking current stock. Please wait.';
    if (this.productService.error()) return this.productService.error();
    return validateOrderItems(this.items().map((item) => ({
      productId: item.product.id, name: item.product.name, size: item.product.size, quantity: item.quantity
    })), this.productService.products()).messages.join(' ');
  });
  readonly itemCount = computed(() => this.state().reduce((count, item) => count + item.quantity, 0));
  readonly subtotal = computed(() => this.items().reduce((total, item) => total + item.product.price * item.quantity, 0));
  readonly discount = computed(() => (this.subtotal() * this.discountPercentage()) / 100);
  readonly taxRate = 0.18; // 18% GST (configurable)
  readonly tax = computed(() => {
    const afterDiscount = this.subtotal() - this.discount();
    return Math.round(afterDiscount * this.taxRate * 100) / 100;
  });
  readonly total = computed(() => this.subtotal() - this.discount() + this.tax());

  add(product: Product): boolean {
    const currentProduct = this.productService.getProductById(product.id);
    if (!this.productService.loaded() || this.productService.error() || !currentProduct) return false;
    const quantity = this.state().find((item) => item.product.id === product.id)?.quantity ?? 0;
    if (quantity >= (currentProduct.stock ?? 0)) return false;
    this.state.update((items) => {
      const existing = items.find((item) => item.product.id === product.id);
      return existing
        ? items.map((item) => item.product.id === product.id ? { ...item, quantity: item.quantity + 1 } : item)
        : [...items, { product: currentProduct, quantity: 1 }];
    });
    return true;
  }

  setQuantity(id: string, quantity: number): void {
    if (!Number.isSafeInteger(quantity)) return;
    if (quantity < 1) {
      this.remove(id);
      return;
    }
    this.state.update((items) => items.map((item) => {
      if (item.product.id !== id) return item;
      const stock = this.productService.getProductById(id)?.stock ?? 0;
      return { ...item, quantity: quantity < item.quantity ? quantity : Math.min(quantity, stock) };
    }).filter((item) => item.quantity > 0));
  }

  remove(id: string): void {
    this.state.update((items) => items.filter((item) => item.product.id !== id));
  }

  clear(): void {
    this.state.set([]);
    this.discountCode.set('');
    this.discountPercentage.set(0);
  }

  applyCoupon(code: string, discountPercent: number): boolean {
    // Validate coupon (you can add backend validation later)
    if (discountPercent > 0 && discountPercent <= 100) {
      this.discountCode.set(code);
      this.discountPercentage.set(discountPercent);
      return true;
    }
    return false;
  }

  removeCoupon(): void {
    this.discountCode.set('');
    this.discountPercentage.set(0);
  }

  getCurrentCoupon(): string {
    return this.discountCode();
  }

  isEmpty(): boolean {
    return this.state().length === 0;
  }

  getCartSummary() {
    return {
      items: this.items(),
      itemCount: this.itemCount(),
      subtotal: this.subtotal(),
      discount: this.discount(),
      tax: this.tax(),
      total: this.total(),
      coupon: this.discountCode()
    };
  }
}
