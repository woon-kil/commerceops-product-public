'use client';

import { useActionState } from 'react';
import type { CartFormState } from './actions';

type Props = {
  action: (state: CartFormState, form: FormData) => Promise<CartFormState>;
  quantity: number;
  max: number;
  label: string;
  pendingLabel: string;
};

/** 수량 설정 폼. 실패하면(재고 초과 등) 입력값을 유지하고 API의 안내를 보여 줍니다. */
export function QuantityForm({ action, quantity, max, label, pendingLabel }: Props) {
  const [state, formAction, pending] = useActionState(action, { quantity: String(quantity) });
  return (
    <form className="cart-form" action={formAction}>
      {state.error && <p className="form-error" role="alert">{state.error}</p>}
      <label>
        수량
        <input name="quantity" type="number" min={1} max={max} step={1} defaultValue={state.quantity} required />
      </label>
      <button type="submit" disabled={pending}>{pending ? pendingLabel : label}</button>
    </form>
  );
}

/** 항목 삭제 버튼. 실패하면 안내를 보여 줍니다. */
export function RemoveForm({ action, name }: { action: (state: CartFormState) => Promise<CartFormState>; name: string }) {
  const [state, formAction, pending] = useActionState(action, { quantity: '' });
  return (
    <form className="cart-remove" action={formAction}>
      {state.error && <p className="form-error" role="alert">{state.error}</p>}
      <button type="submit" disabled={pending} aria-label={`${name} 삭제`}>{pending ? '삭제 중…' : '삭제'}</button>
    </form>
  );
}
