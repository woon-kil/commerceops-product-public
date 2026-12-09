import Link from 'next/link';

/** 다른 고객의 주문과 없는 주문을 구분하지 않습니다. */
export default function OrderNotFound() {
  return (
    <>
      <h1>주문을 찾을 수 없습니다.</h1>
      <p>주문번호를 확인해 주세요. 본인이 주문한 내역만 볼 수 있습니다.</p>
      <Link href="/">상품 목록으로</Link>
    </>
  );
}
