import type { Metadata } from 'next';
import Link from 'next/link';
import { adminRequest } from '../../admin-api';
import { AdminProblem } from '../../admin-problem';
import { createProduct } from '../actions';
import { ProductForm } from '../product-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '새 상품 등록 | CommerceOps' };

export default async function NewProductPage() {
  // 등록 양식도 관리자에게만 보여 줍니다. 등록 요청 자체는 API가 다시 확인합니다.
  const access = await adminRequest('GET', '/products');
  return (
    <>
      <Link href="/admin/products">상품 관리로</Link>
      <h1 className="detail-title">새 상품 등록</h1>
      {access.ok
        ? <ProductForm mode="create" action={createProduct} initial={{}} />
        : <AdminProblem failure={access} retryHref="/admin/products/new" />}
    </>
  );
}
