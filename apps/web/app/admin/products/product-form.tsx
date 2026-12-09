'use client';

import { useActionState } from 'react';
import type { ProductFormState } from './actions';

type Props = {
  action: (state: ProductFormState, form: FormData) => Promise<ProductFormState>;
  initial: Record<string, string>;
  /** 등록 화면에서만 SKU를 입력받습니다. 수정 화면에서는 SKU와 공개 상태 선택을 다르게 보여 줍니다. */
  mode: 'create' | 'edit';
};

/** 실패하면 입력값을 그대로 돌려받아 다시 채웁니다. 저장에 성공하면 서버 액션이 등록은 수정 화면으로, 수정은 목록으로 이동합니다. */
export function ProductForm({ action, initial, mode }: Props) {
  const [state, formAction, pending] = useActionState(action, { values: initial });
  const value = (name: string) => state.values[name] ?? '';
  return (
    <form className="product-form" action={formAction}>
      {state.error && <p className="form-error" role="alert">{state.error}</p>}
      {mode === 'create' && (
        <label>
          SKU <span className="field-note">영문 대문자·숫자·하이픈, 등록 후 변경할 수 없습니다.</span>
          <input name="sku" defaultValue={value('sku')} required maxLength={40} pattern="[A-Z0-9]+(-[A-Z0-9]+)*" />
        </label>
      )}
      <label>
        상품명
        <input name="name" defaultValue={value('name')} required maxLength={120} />
      </label>
      <label>
        설명
        <textarea name="description" defaultValue={value('description')} maxLength={300} rows={3} />
      </label>
      <label>
        가격(원)
        <input name="priceKrw" type="number" min={1} max={10000000} step={1} defaultValue={value('priceKrw')} required />
      </label>
      {mode === 'edit' ? (
        <label>
          공개 상태
          <select name="active" defaultValue={value('active')}>
            <option value="false">비공개</option>
            <option value="true">공개</option>
          </select>
        </label>
      ) : (
        <p className="field-note">새 상품은 비공개로 등록됩니다. 공개는 수정 화면에서 바꿉니다.</p>
      )}
      <button type="submit" disabled={pending}>{pending ? '저장 중…' : mode === 'create' ? '등록' : '저장'}</button>
    </form>
  );
}
