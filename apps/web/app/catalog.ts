export type Product = {
  sku: string;
  name: string;
  description: string;
  priceKrw: number;
  stock: number;
};

export const productPrice = new Intl.NumberFormat('ko-KR', {
  style: 'currency',
  currency: 'KRW',
});

async function catalogRequest(path: string) {
  const origin = process.env.API_INTERNAL_URL ?? 'http://127.0.0.1:3001';
  return fetch(new URL(path, origin), {
    cache: 'no-store',
    signal: AbortSignal.timeout(4000),
  });
}

export async function getProducts(): Promise<Product[]> {
  const response = await catalogRequest('/api/v1/products');
  if (!response.ok) throw new Error(`Catalog API: ${response.status}`);
  const data: { items: Product[] } = await response.json();
  return data.items;
}

export async function getProduct(sku: string): Promise<Product | null> {
  const response = await catalogRequest(`/api/v1/products/${encodeURIComponent(sku)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Catalog API: ${response.status}`);
  return response.json();
}
