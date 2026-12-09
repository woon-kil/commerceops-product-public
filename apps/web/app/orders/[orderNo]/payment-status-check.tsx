'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

const MAX_CHECKS = 5;
const INTERVAL_MS = 3000;

/**
 * 결제 결과를 확인 중일 때(202, 응답 없음, 이 주문의 앞선 결제를 확인 중, 주문 조회 실패) 주문 상태를 3초마다 최대 5번 다시 조회합니다.
 * 다시 그린 주문 화면이 결제 완료·예약 만료 등을 보이면 이 안내는 사라집니다.
 */
export function PaymentStatusCheck() {
  const router = useRouter();
  const [checks, setChecks] = useState(0);
  useEffect(() => {
    if (checks >= MAX_CHECKS) return;
    const timer = setTimeout(() => {
      setChecks((n) => n + 1);
      router.refresh();
    }, INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [checks, router]);
  return (
    <p className="notice" role="status" data-testid="payment-pending">
      이 주문의 결제 결과를 확인하고 있습니다. 주문 상태를 다시 조회합니다({checks}/{MAX_CHECKS}).
      {checks >= MAX_CHECKS && <> 아직 확인되지 않았습니다. 잠시 후 <a href="?payment=pending">다시 확인</a>해 주세요. 확인될 때까지 다시 결제하지 마세요.</>}
    </p>
  );
}
