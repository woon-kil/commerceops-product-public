'use client';

import { useActionState } from 'react';
import type { TrackFormState } from './actions';

/** 배송 상태 갱신 버튼. 조회 실패 사유를 바로 아래에 보여 줍니다. */
export function TrackForm({ action }: { action: (state: TrackFormState, form: FormData) => Promise<TrackFormState> }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form className="admin-ship-form" action={formAction} aria-label="배송 상태 갱신">
      {state.error && <p className="form-error" role="alert">{state.error}</p>}
      <button type="submit" disabled={pending}>{pending ? '조회 중…' : '배송 상태 갱신'}</button>
    </form>
  );
}
