import type { Metadata } from 'next';
import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { productPrice } from '../../../catalog';
import { adminRequest, type AdminProduct } from '../../admin-api';
import { AdminProblem } from '../../admin-problem';
import { updateProduct } from '../actions';
import { ProductForm } from '../product-form';
import type { StockSnapshot } from '../stock-schema';
import { StockPanel } from '../stock-panel';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '상품 수정 | CommerceOps' };

export default async function EditProductPage({ params, searchParams }: PageProps<'/admin/products/[sku]'>) {
  const { sku } = await params;
  const { created } = await searchParams;
  const path = `/products/${encodeURIComponent(sku)}`;
  const [result, history] = await Promise.all([
    adminRequest<AdminProduct>('GET', path),
    adminRequest<StockSnapshot>('GET', `${path}/stock-adjustments`),
  ]);
  return (
    <>
      <Link href="/admin/products">상품 관리로</Link>
      <h1 className="detail-title">상품 수정</h1>
      {!result.ok ? (
        <AdminProblem failure={result} retryHref={`/admin/products/${encodeURIComponent(sku)}`} />
      ) : (
        <>
          {created === '1' && (
            <p className="notice" role="status">{result.data.sku} 상품을 등록했습니다. 비공개 상태이며, 이 화면에서 공개할 수 있습니다.</p>
          )}
          <p>
            SKU <strong>{result.data.sku}</strong> · 현재 {productPrice.format(result.data.priceKrw)}
            <br />
            <span className="field-note">SKU는 바꿀 수 없고, 재고는 아래 재고 조정으로만 바꿉니다.</span>
          </p>
          <ProductForm
            mode="edit"
            action={updateProduct.bind(null, result.data.sku)}
            initial={{
              name: result.data.name,
              description: result.data.description,
              priceKrw: String(result.data.priceKrw),
              active: String(result.data.active),
            }}
          />

          <h2 className="section-title">재고 조정</h2>
          {/* 재고 조회가 실패해도 화면은 열고, 재고 영역이 브라우저에서 다시 불러옵니다. */}
          <StockPanel sku={result.data.sku} initialRequestId={randomUUID()} initial={history.ok ? history.data : undefined} />
        </>
      )}
    </>
  );
}
