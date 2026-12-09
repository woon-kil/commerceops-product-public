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

/** 정수 형식이면 숫자로 보내고, 아니면 그대로 보내 API가 400으로 거절하게 합니다. */
function deltaValue(raw: string): number | string {
  return /^[+-]?\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
}

/**
 * 요청 식별자는 화면을 그릴 때 만들어 폼에 넣습니다. 실패 후 같은 내용으로 다시 보내면 같은 식별자가 쓰이므로,
 * 응답만 잃어버린 요청을 다시 보내도 재고가 두 번 바뀌지 않습니다. 성공하면 새 화면에서 새 식별자를 받습니다.
 */
export async function adjustStock(sku: string, _previous: ProductFormState, form: FormData): Promise<ProductFormState> {
  const values = { requestId: field(form, 'requestId'), delta: field(form, 'delta'), reason: field(form, 'reason') };
  const result = await adminRequest<{ adjustment: { id: number } }>('POST', `/products/${encodeURIComponent(sku)}/stock-adjustments`, {
    requestId: values.requestId,
    delta: deltaValue(values.delta),
    reason: values.reason,
  });
  if (!result.ok && result.unconfirmed) {
    // 커밋됐을 수 있으므로 미반영으로 안내하지 않습니다. 같은 요청 식별자·같은 내용의 재전송은 한 번만 반영됩니다.
    return {
      error: '재고 반영 결과를 확인하지 못했습니다. 반영되었을 수 있습니다. 이 화면에서 「같은 내용으로 다시 반영」을 누르면 한 번만 반영되고 결과가 표시됩니다. 새로 고치면 새 조정으로 처리되니, 새로 고쳤다면 먼저 최근 조정 이력을 확인해 주세요.',
      unconfirmed: true,
      values,
    };
  }
  if (!result.ok) return { error: failureMessage(result), values };
  redirect(`/admin/products/${encodeURIComponent(sku)}?adjusted=${result.data.adjustment.id}`);
}
