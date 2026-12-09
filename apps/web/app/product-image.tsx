import Image from 'next/image';

// 공개판에는 출처가 확인된 상품 사진이 없어 모든 상품이 기본 이미지를 씁니다.
// 사진을 넣으려면 apps/web/public/products/에 파일을 두고 ['SKU', { file, alt }] 항목을 추가합니다.
const demoImages = new Map<string, { file: string; alt: string }>();

/** 사진이 등록되지 않은 상품에 쓰는 공용 기본 이미지입니다. */
const placeholderImage = { file: 'placeholder.svg', alt: '상품 사진이 아직 없습니다' };

export function ProductImage({ sku, detail = false }: { sku: string; detail?: boolean }) {
  const image = demoImages.get(sku) ?? placeholderImage;

  return (
    <Image
      className="product-image"
      src={`/products/${image.file}`}
      alt={detail ? image.alt : ''}
      width={960}
      height={640}
      sizes={detail
        ? '(max-width: 42rem) calc(100vw - 5rem), 38rem'
        : '(max-width: 40rem) calc(100vw - 5rem), (max-width: 56rem) 42vw, 21rem'}
    />
  );
}
