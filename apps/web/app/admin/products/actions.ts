'use server';

import { redirect } from 'next/navigation';
import { adminRequest, failureMessage } from '../admin-api';

export type ProductFormState = { error?: string; unconfirmed?: boolean; values: Record<string, string> };

function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

/** 숫자 형식이면 숫자로 보내고, 아니면 그대로 보내 API가 400으로 거절하게 합니다. */
function priceValue(raw: string): number | string {
  return /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : raw;
}

export async function createProduct(_previous: ProductFormState, form: FormData): Promise<ProductFormState> {
  const values = {
    sku: field(form, 'sku').trim(),
    name: field(form, 'name'),
    description: field(form, 'description'),
    priceKrw: field(form, 'priceKrw'),
  };
  const result = await adminRequest('POST', '/products', { ...values, priceKrw: priceValue(values.priceKrw) });
  if (!result.ok) return { error: failureMessage(result), values };
  // 목록은 페이지로 나뉘어 새 상품이 안 보일 수 있으므로 등록한 SKU의 수정 화면으로 바로 이동합니다.
  redirect(`/admin/products/${encodeURIComponent(values.sku)}?created=1`);
}

export async function updateProduct(sku: string, _previous: ProductFormState, form: FormData): Promise<ProductFormState> {
  const values = {
    name: field(form, 'name'),
    description: field(form, 'description'),
    priceKrw: field(form, 'priceKrw'),
    active: field(form, 'active'),
  };
  const result = await adminRequest('PATCH', `/products/${encodeURIComponent(sku)}`, {
    name: values.name,
    description: values.description,
    priceKrw: priceValue(values.priceKrw),
    active: values.active === 'true',
  });
  if (!result.ok) return { error: failureMessage(result), values };
  redirect(`/admin/products?saved=${encodeURIComponent(sku)}`);
}
