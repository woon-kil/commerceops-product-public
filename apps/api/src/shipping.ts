import { createHash } from 'node:crypto';
import { BadRequestException, Injectable } from '@nestjs/common';
import { plainObject, rejectUnknownKeys } from './admin';

/**
 * 주문 배송지와 배송비.
 * 배송지는 개인정보이므로 오류 메시지·로그에 입력값을 넣지 않습니다. 검사에 실패하면 어느 항목이 틀렸는지만 알립니다.
 */

export interface ShippingAddress {
  recipientName: string;
  /** 숫자만 남긴 전화번호 */
  phone: string;
  postalCode: string;
  address1: string;
  /** 상세 주소. 없으면 빈 문자열 */
  address2: string;
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_SHIPPING_FEE_KRW = 1_000_000;

/** 앞뒤 공백을 지우고 연속 공백을 하나로 줄입니다. 제어 문자나 길이가 맞지 않으면 항목 이름만 담아 400입니다. */
function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== 'string' || CONTROL.test(value)) throw new BadRequestException(`${label} 형식이 올바르지 않습니다.`);
  const normalized = value.trim().replace(/\s+/g, ' ');
  if ([...normalized].length < min || [...normalized].length > max) throw new BadRequestException(`${label}은(는) ${min}~${max}자여야 합니다.`);
  return normalized;
}

/** 본문의 shipping 객체를 검사해 정규형으로 바꿉니다. 같은 배송지는 공백·하이픈 차이와 상관없이 같은 값이 됩니다. */
export function normalizeShipping(input: unknown): ShippingAddress {
  if (input === undefined || input === null) throw new BadRequestException('배송지를 입력해 주세요.');
  const value = plainObject(input);
  rejectUnknownKeys(value, ['recipientName', 'phone', 'postalCode', 'address1', 'address2']);
  const phone = typeof value.phone === 'string' ? value.phone.replace(/[\s-]/g, '') : '';
  if (!/^0\d{8,10}$/.test(phone)) throw new BadRequestException('연락처는 0으로 시작하는 숫자 9~11자리여야 합니다.');
  const postalCode = typeof value.postalCode === 'string' ? value.postalCode.trim() : '';
  if (!/^\d{5}$/.test(postalCode)) throw new BadRequestException('우편번호는 숫자 5자리여야 합니다.');
  return {
    recipientName: text(value.recipientName, '받는 분', 1, 50),
    phone,
    postalCode,
    address1: text(value.address1, '주소', 1, 200),
    address2: text(value.address2 ?? '', '상세 주소', 0, 100),
  };
}

/** 정규화한 배송지의 SHA-256. 같은 요청 키로 배송지를 바꿔 보냈는지 판정하는 데만 씁니다. */
export const shippingHash = (address: ShippingAddress) => createHash('sha256').update(JSON.stringify([
  address.recipientName, address.phone, address.postalCode, address.address1, address.address2,
])).digest();

/** SHIPPING_FEE_KRW: 주문 하나에 붙는 고정 배송비(원). 비우면 0원, 0~1,000,000 정수가 아니면 시작 오류입니다. */
export function shippingFeeKrw(value = process.env.SHIPPING_FEE_KRW): number {
  if (value === undefined || value === '') return 0;
  const fee = /^\d{1,7}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(fee) || fee > MAX_SHIPPING_FEE_KRW) {
    throw new Error(`SHIPPING_FEE_KRW must be an integer between 0 and ${MAX_SHIPPING_FEE_KRW}`);
  }
  return fee;
}

/** 서버 시작 시 배송비 설정을 한 번 읽습니다. 이미 만든 주문은 저장된 배송비를 쓰므로 설정을 바꿔도 금액이 바뀌지 않습니다. */
@Injectable()
export class ShippingFeeConfig {
  readonly feeKrw = shippingFeeKrw();
}
