import Link from 'next/link';

export default function ProductNotFound() {
  return (
    <>
      <h1>상품을 찾을 수 없습니다.</h1>
      <Link href="/">상품 목록으로</Link>
    </>
  );
}
