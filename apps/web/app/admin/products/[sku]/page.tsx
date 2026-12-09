import type { Metadata } from 'next';
import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { productPrice } from '../../../catalog';
import { adminRequest, failureMessage, type AdminProduct } from '../../admin-api';
import { AdminProblem } from '../../admin-problem';
import { adjustStock, updateProduct } from '../actions';
import { ProductForm } from '../product-form';
import { StockForm } from '../stock-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '상품 수정 | CommerceOps' };

type StockAdjustment = {
  id: number;
  delta: number;
  stockBefore: number;
  stockAfter: number;
  reason: string;
  adminUserId: number;
  createdAt: string;
};

const koreanTime = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Seoul' });
const signed = (delta: number) => (delta > 0 ? `+${delta}` : `${delta}`);

export default async function EditProductPage({ params, searchParams }: PageProps<'/admin/products/[sku]'>) {
  const { sku } = await params;
  const { created, adjusted } = await searchParams;
  const path = `/products/${encodeURIComponent(sku)}`;
  const [result, history] = await Promise.all([
    adminRequest<AdminProduct>('GET', path),
    adminRequest<{ stock: number; items: StockAdjustment[] }>('GET', `${path}/stock-adjustments`),
  ]);
  const applied = history.ok && typeof adjusted === 'string' ? history.data.items.find((item) => String(item.id) === adjusted) : undefined;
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
          {applied && (
            <p className="notice" role="status">
              재고를 반영했습니다: {applied.stockBefore}개 → <strong>{applied.stockAfter}개</strong> ({signed(applied.delta)}, {applied.reason})
            </p>
          )}
          <p>
            SKU <strong>{result.data.sku}</strong> · 재고 {result.data.stock}개 · 현재 {productPrice.format(result.data.priceKrw)}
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
          <p>현재 재고 <strong className="stock-now">{result.data.stock}개</strong></p>
          <StockForm action={adjustStock.bind(null, result.data.sku)} requestId={randomUUID()} />

          <h2 className="section-title">최근 조정 이력</h2>
          {!history.ok ? (
            <p className="form-error" role="alert">{failureMessage(history)}</p>
          ) : history.data.items.length === 0 ? (
            <p className="field-note">아직 조정 이력이 없습니다.</p>
          ) : (
            <table className="admin-table" aria-label="최근 재고 조정 이력">
              <thead>
                <tr><th>시각(한국)</th><th>증감</th><th>변경 전 → 후</th><th>사유</th><th>담당자</th></tr>
              </thead>
              <tbody>
                {history.data.items.map((item) => (
                  <tr key={item.id}>
                    <td>{koreanTime.format(new Date(item.createdAt))}</td>
                    <td className="number">{signed(item.delta)}</td>
                    <td className="number">{item.stockBefore} → {item.stockAfter}</td>
                    <td>{item.reason}</td>
                    <td>관리자 #{item.adminUserId}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}
