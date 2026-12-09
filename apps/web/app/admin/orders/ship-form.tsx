'use client';

import Link from 'next/link';
import { useActionState } from 'react';
import type { ShipFormState } from './actions';

type Props = {
  action: (state: ShipFormState, form: FormData) => Promise<ShipFormState>;
  carriers: { code: string; name: string }[];
};

/** 운송장 등록 폼. 이미 발송된 주문이면 API가 409로 거절하고 먼저 저장된 운송장을 유지합니다. */
export function ShipForm({ action, carriers }: Props) {
  const [state, formAction, pending] = useActionState(action, { values: {} });
  return (
    <form className="admin-ship-form" action={formAction} aria-label="운송장 등록">
      {state.error && (
        <p className="form-error" role="alert">
          {state.error}
          {state.checkHref && <> <Link href={state.checkHref}>발송 완료 목록에서 이 주문 확인</Link></>}
        </p>
      )}
      <select name="carrier" defaultValue={state.values.carrier ?? ''} required aria-label="택배사">
        <option value="" disabled>택배사</option>
        {carriers.map((carrier) => <option key={carrier.code} value={carrier.code}>{carrier.name}</option>)}
      </select>
      <input name="trackingNumber" defaultValue={state.values.trackingNumber ?? ''} required maxLength={40} inputMode="numeric"
        placeholder="운송장 번호(숫자 9~14자리)" aria-label="운송장 번호" />
      <button type="submit" disabled={pending}>{pending ? '등록 중…' : '발송 처리'}</button>
    </form>
  );
}
