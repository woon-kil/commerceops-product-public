'use client';

import { useActionState } from 'react';
import type { TrackFormState } from './actions';

/** 미접수가 확정된 발송 알림(SMS)을 다시 보내는 버튼. 실패 사유를 바로 아래에 보여 줍니다. */
export function NotifyRetryForm({ action }: { action: (state: TrackFormState, form: FormData) => Promise<TrackFormState> }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form className="admin-ship-form" action={formAction} aria-label="발송 알림 다시 보내기">
      {state.error && <p className="form-error" role="alert">{state.error}</p>}
      <button type="submit" disabled={pending}>{pending ? '요청 중…' : '알림 다시 보내기'}</button>
    </form>
  );
}
