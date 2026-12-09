'use client';

import { useActionState } from 'react';
import type { ProductFormState } from './actions';

type Props = {
  action: (state: ProductFormState, form: FormData) => Promise<ProductFormState>;
  requestId: string;
};

/**
 * 재고 증감 폼. 실패하면 입력값과 같은 요청 식별자를 유지해 그대로 다시 보낼 수 있습니다.
 * 결과를 확인하지 못한 실패 뒤에는 입력을 고정해, 다시 누르면 같은 요청으로만 재전송되게 합니다.
 */
export function StockForm({ action, requestId }: Props) {
  const [state, formAction, pending] = useActionState(action, { values: { requestId } });
  const value = (name: string) => state.values[name] ?? '';
  return (
    <form className="product-form" action={formAction} aria-label="재고 조정">
      {state.error && <p className="form-error" role="alert">{state.error}</p>}
      <input type="hidden" name="requestId" value={value('requestId')} />
      <label>
        증감 수량 <span className="field-note">입고는 양수, 출고·폐기는 음수. 재고가 0 아래로 내려가면 거절됩니다.</span>
        <input name="delta" type="number" step={1} min={-1000000} max={1000000} defaultValue={value('delta')} readOnly={state.unconfirmed} required />
      </label>
      <label>
        조정 사유
        <input name="reason" defaultValue={value('reason')} readOnly={state.unconfirmed} required maxLength={200} placeholder="예: 입고 10개, 파손 폐기" />
      </label>
      <button type="submit" disabled={pending}>{pending ? '반영 중…' : state.unconfirmed ? '같은 내용으로 다시 반영' : '재고 반영'}</button>
    </form>
  );
}
