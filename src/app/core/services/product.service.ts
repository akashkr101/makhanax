import { Injectable, OnDestroy, signal } from '@angular/core';
import { getApp, getApps, initializeApp } from 'firebase/app';
import { collection, deleteDoc, doc, getDoc, getDocsFromServer, getFirestore, onSnapshot, QuerySnapshot, DocumentData, runTransaction, setDoc, updateDoc } from 'firebase/firestore';
import { environment } from '../../../environments/environment';
import { PRODUCTS } from '../../data/product-data';
import { Product } from '../../models/product';

const defaultInitialStock = 25;

@Injectable({ providedIn: 'root' })
export class ProductService implements OnDestroy {
  readonly products = signal<Product[]>(PRODUCTS.map((product) => ({ ...product, stock: 0 })));
  readonly error = signal('');
  readonly loaded = signal(false);

  private readonly firebaseApp = getApps().length ? getApp() : initializeApp(environment.firebase);
  private readonly firestore = getFirestore(this.firebaseApp);
  private unsubscribeProducts?: () => void;

  async load(): Promise<void> {
    if (this.unsubscribeProducts) return;
    this.unsubscribeProducts = onSnapshot(collection(this.firestore, 'products'), { includeMetadataChanges: true }, (snapshot) => {
      if (snapshot.metadata.fromCache) return;
      this.applySnapshot(snapshot);
    }, (error: unknown) => {
      this.unsubscribeProducts = undefined;
      this.error.set('Live stock is unavailable. Please reconnect before checking out.');
      console.error('Watching products failed:', error);
    });
    try {
      await this.refresh();
    } catch (error: unknown) {
      console.error('Loading products from Firestore failed:', error);
    }
  }

  async refresh(): Promise<void> {
    try {
      this.applySnapshot(await getDocsFromServer(collection(this.firestore, 'products')));
    } catch (error: unknown) {
      this.error.set('Could not verify current stock. Please reconnect and try again.');
      throw error;
    }
  }

  ngOnDestroy(): void {
    this.unsubscribeProducts?.();
  }

  private applySnapshot(snapshot: QuerySnapshot<DocumentData>): void {
    const cloudProducts = snapshot.docs.map((productDoc) => ({ ...productDoc.data(), id: productDoc.id } as Product));
    const cloudById = new Map(cloudProducts.map((product) => [product.id, product]));
    const defaultProducts = PRODUCTS.map((product) => {
      const cloudProduct = cloudById.get(product.id);
      return this.withDefaultStock(cloudProduct
        ? { ...product, ...cloudProduct, id: product.id, category: product.category, size: product.size }
        : { ...product, stock: 0 });
    });
    const defaultProductIds = new Set(PRODUCTS.map((product) => product.id));
    const customProducts = cloudProducts
      .filter((product) => !defaultProductIds.has(product.id))
      .map((product) => this.withDefaultStock({ ...product, size: product.size?.trim() || '250g' }));
    this.products.set([...defaultProducts, ...customProducts]);
    this.error.set('');
    this.loaded.set(true);
  }

  async addProduct(product: Omit<Product, 'id'>): Promise<void> {
    const productToSave = { ...product, size: product.size.trim() || '250g', stock: product.stock ?? defaultInitialStock };
    const id = await this.createProductDocumentId(product.name);
    await setDoc(doc(this.firestore, 'products', id), productToSave);
    this.products.update((products) => [...products, { ...productToSave, id }]);
  }

  async updateProduct(id: string, changes: Partial<Product>, originalStock: number): Promise<void> {
    const { id: _ignoredId, ...productChanges } = changes;
    if (productChanges.stock === originalStock) delete productChanges.stock;
    if (productChanges.stock !== undefined && (!Number.isSafeInteger(productChanges.stock) || productChanges.stock < 0)) {
      throw new Error('Stock must be a non-negative whole number.');
    }
    await runTransaction(this.firestore, async (transaction) => {
      const ref = doc(this.firestore, 'products', id);
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) throw new Error('This product no longer exists. Refresh the catalog.');
      if (productChanges.stock !== undefined && snapshot.data()['stock'] !== originalStock) {
        throw new Error('Stock changed while editing. Reopen this product before changing its stock.');
      }
      transaction.update(ref, productChanges);
    });
  }

  async deleteProduct(id: string): Promise<void> {
    await deleteDoc(doc(this.firestore, 'products', id));
    this.products.update((products) => products.filter((product) => product.id !== id));
  }

  async setStock(id: string, stock: number): Promise<void> {
    if (!Number.isSafeInteger(stock) || stock < 0) throw new Error('Stock must be a non-negative whole number.');
    await updateDoc(doc(this.firestore, 'products', id), { stock });
    this.products.update((products) => products.map((product) => product.id === id ? { ...product, stock } : product));
  }

  async ensureDefaultProducts(): Promise<void> {
    await runTransaction(this.firestore, async (transaction) => {
      const snapshots = await Promise.all(PRODUCTS.map((product) =>
        transaction.get(doc(this.firestore, 'products', product.id))));
      PRODUCTS.forEach((product, index) => {
        if (!snapshots[index].exists()) {
          transaction.set(doc(this.firestore, 'products', product.id),
            this.toFirestoreProduct({ ...product, stock: defaultInitialStock }));
        }
      });
    });
    await this.refresh();
  }

  searchByName(query: string): Product[] {
    const lowerQuery = query.toLowerCase();
    return this.products().filter((product) =>
      product.name.toLowerCase().includes(lowerQuery) ||
      product.description.toLowerCase().includes(lowerQuery)
    );
  }

  filterByCategory(category: string): Product[] {
    if (!category) return this.products();
    return this.products().filter((product) => product.category === category);
  }

  filterByPriceRange(minPrice: number, maxPrice: number): Product[] {
    return this.products().filter((product) => product.price >= minPrice && product.price <= maxPrice);
  }

  sortByPrice(ascending: boolean = true): Product[] {
    return [...this.products()].sort((a, b) => ascending ? a.price - b.price : b.price - a.price);
  }

  sortByName(ascending: boolean = true): Product[] {
    return [...this.products()].sort((a, b) =>
      ascending ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name)
    );
  }

  getProductById(id: string): Product | undefined {
    return this.products().find((product) => product.id === id);
  }

  getAvailableProducts(): Product[] {
    return this.products().filter((product) => (product.stock ?? 0) > 0);
  }

  private async createProductDocumentId(name: string): Promise<string> {
    const baseId = this.toProductDocumentId(name);
    let id = baseId;
    let suffix = 2;
    while ((await getDoc(doc(this.firestore, 'products', id))).exists()) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    return id;
  }

  private toProductDocumentId(name: string): string {
    return name.trim().toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || `product-${Date.now()}`;
  }

  private toFirestoreProduct(product: Product): Omit<Product, 'id'> {
    const { id: _ignoredId, ...productData } = product;
    return productData;
  }

  private withDefaultStock(product: Product): Product;
  private withDefaultStock(products: Product[]): Product[];
  private withDefaultStock(productOrProducts: Product | Product[]): Product | Product[] {
    if (Array.isArray(productOrProducts)) return productOrProducts.map((product) => this.withDefaultStock(product));
    const stock = productOrProducts.stock;
    return { ...productOrProducts, stock: typeof stock === 'number' && Number.isSafeInteger(stock) && stock >= 0 ? stock : 0 };
  }
}
