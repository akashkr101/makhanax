export interface OrderValidationItem {
  productId?: string;
  name: string;
  size: string;
  quantity: number;
}

export interface InventoryCatalogItem {
  id: string;
  name: string;
  size: string;
  stock?: number;
  price: number;
}

export interface OrderValidationResult {
  valid: boolean;
  subtotal: number;
  messages: string[];
  itemTotals: Array<{ productId?: string; name: string; size: string; quantity: number; unitPrice: number; total: number }>;
}

export function validateOrderItems(
  items: OrderValidationItem[],
  catalog: InventoryCatalogItem[]
): OrderValidationResult {
  const messages: string[] = [];
  const itemTotals: OrderValidationResult['itemTotals'] = [];
  let subtotal = 0;

  if (!items || items.length === 0) {
    return { valid: false, subtotal: 0, messages: ['Cart is empty.'], itemTotals: [] };
  }
  if (new Set(items.map((item) => item.productId ?? `${item.name}:${item.size}`)).size > 8) {
    return { valid: false, subtotal: 0, messages: ['Orders support up to 8 distinct products. Remove a product to continue.'], itemTotals: [] };
  }

  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
      messages.push(`Invalid quantity for ${item?.name ?? 'an item'}.`);
      continue;
    }

    const product = catalog.find((candidate) => {
      if (item.productId) return candidate.id === item.productId;
      return candidate.name === item.name && candidate.size === item.size;
    });

    if (!product) {
      messages.push(`${item.name} (${item.size}) is not available in the catalog.`);
      continue;
    }

    const stockAvailable = product.stock ?? 0;
    const alreadyRequested = itemTotals
      .filter((entry) => entry.productId === product.id)
      .reduce((sum, entry) => sum + entry.quantity, 0);
    if (item.quantity + alreadyRequested > stockAvailable) {
      messages.push(stockAvailable === 0
        ? `${product.name} (${product.size}) is out of stock.`
        : `${product.name} (${product.size}) only has ${stockAvailable} unit(s) left in stock.`);
      continue;
    }

    const total = product.price * item.quantity;
    subtotal += total;
    itemTotals.push({
      productId: item.productId ?? product.id,
      name: product.name,
      size: product.size,
      quantity: item.quantity,
      unitPrice: product.price,
      total
    });
  }

  return {
    valid: messages.length === 0 && itemTotals.length > 0,
    subtotal,
    messages,
    itemTotals
  };
}
