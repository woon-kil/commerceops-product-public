import type { Metadata } from 'next';
import Link from 'next/link';
import { productPrice } from '../../catalog';
import { adminRequest, type AdminProduct } from '../admin-api';
import { AdminProblem } from '../admin-problem';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '상품 관리 | CommerceOps' };

type AdminProductPage = { items: AdminProduct[]; page: number; pageSize: number; total: number };

/** 검색어를 유지한 채 페이지 링크를 만듭니다. */
function listHref(page: number, sku: string): string {
  const query = new URLSearchParams();
  if (sku) query.set('sku', sku);
  if (page > 1) query.set('page', String(page));
  const text = query.toString();
  return text ? `/admin/products?${text}` : '/admin/products';
}

export default async function AdminProductsPage({ searchParams }: PageProps<'/admin/products'>) {
  const { saved, page, sku } = await searchParams;
  const search = typeof sku === 'string' ? sku.trim() : '';
  // 검증은 API가 합니다. 잘못된 값이면 400 안내가 나옵니다.
  const query = new URLSearchParams();
  if (search) query.set('sku', search);
  if (typeof page === 'string') query.set('page', page);
  const result = await adminRequest<AdminProductPage>('GET', query.size ? `/products?${query}` : '/products');
  return (
    <>
      <h1>상품 관리</h1>
      {!result.ok ? (
        <AdminProblem failure={result} retryHref="/admin/products" />
      ) : (
        <>
          {typeof saved === 'string' && <p className="notice" role="status">{saved} 상품을 저장했습니다.</p>}
          <div className="admin-actions">
            <Link href="/admin/products/new">새 상품 등록</Link>
            <form className="admin-search" action="/admin/products" role="search">
              <label>
                SKU 검색 <input name="sku" defaultValue={search} maxLength={40} placeholder="예: MUG-001" />
              </label>
              <button type="submit">검색</button>
              {search && <Link href="/admin/products">전체 보기</Link>}
            </form>
          </div>
          <ProductTable data={result.data} search={search} />
        </>
      )}
    </>
  );
}

function ProductTable({ data, search }: { data: AdminProductPage; search: string }) {
  const lastPage = Math.max(1, Math.ceil(data.total / data.pageSize));
  return (
    <>
      <p className="field-note">
        {search ? `“${search}” 검색 결과 ` : '전체 '}
        {data.total.toLocaleString('ko-KR')}개 · {data.page} / {lastPage} 페이지 · 최근 등록 순
      </p>
      {data.items.length === 0 ? (
        <p className="notice">{search ? '검색어와 일치하는 SKU가 없습니다.' : '이 페이지에 상품이 없습니다.'}</p>
      ) : (
        <table className="admin-table" aria-label="전체 상품">
          <thead>
            <tr><th>SKU</th><th>상품명</th><th>가격</th><th>재고</th><th>상태</th><th><span className="field-note">작업</span></th></tr>
          </thead>
          <tbody>
            {data.items.map((product) => (
              <tr key={product.sku}>
                <td>{product.sku}</td>
                <td>{product.name}</td>
                <td className="number">{productPrice.format(product.priceKrw)}</td>
                <td className="number">{product.stock}</td>
                <td><span className={product.active ? 'public' : 'private'}>{product.active ? '공개' : '비공개'}</span></td>
                <td><Link href={`/admin/products/${encodeURIComponent(product.sku)}`} aria-label={`${product.name} 수정`}>수정</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <nav className="admin-pagination" aria-label="페이지 이동">
        {data.page > 1 && <Link href={listHref(Math.min(data.page - 1, lastPage), search)}>이전 페이지</Link>}
        {data.page < lastPage && <Link href={listHref(data.page + 1, search)}>다음 페이지</Link>}
      </nav>
    </>
  );
}
