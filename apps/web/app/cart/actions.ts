'use server';

import { redirect } from 'next/navigation';
import { cartRequest } from '../cart-api';

export type CartFormState = { error?: string; quantity: string };

/** 정수 형식이면 숫자로 보내고, 아니면 그대로 보내 API가 400으로 거절하게 합니다. */
function quantityValue(raw: string): number | string {
  return /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
}

function quantityField(form: FormData): string {
  const value = form.get('quantity');
  return typeof value === 'string' ? value : '';
}

/** 수량을 그 값으로 설정합니다. 같은 값을 다시 보내도 늘어나지 않습니다. 성공하면 returnTo 화면으로 돌아갑니다. */
export async function setCartQuantity(sku: string, returnTo: 'product' | 'cart', _previous: CartFormState, form: FormData): Promise<CartFormState> {
  const quantity = quantityField(form);
  const result = await cartRequest('PUT', `/items/${encodeURIComponent(sku)}`, { quantity: quantityValue(quantity) });
  if (!result.ok) return { error: result.message, quantity };
  redirect(returnTo === 'product'
    ? `/products/${encodeURIComponent(sku)}?added=${encodeURIComponent(quantity.trim())}`
    : `/cart?updated=${encodeURIComponent(sku)}`);
}

export async function removeCartItem(sku: string, previous: CartFormState): Promise<CartFormState> {
  const result = await cartRequest('DELETE', `/items/${encodeURIComponent(sku)}`);
  if (!result.ok) return { ...previous, error: result.message };
  redirect(`/cart?removed=${encodeURIComponent(sku)}`);
}
