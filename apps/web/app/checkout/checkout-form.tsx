'use client';

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { placeOrder, type PlaceOrderResult } from './actions';

export type CheckoutLine = { sku: string; name: string; quantity: number; cartVersion?: string };

/** 결과를 모르는 주문 요청. 같은 키·같은 품목으로만 다시 보냅니다. */
type PendingOrder = { key: string; lines: CheckoutLine[]; createdAt: string };

/** 브라우저를 함께 쓰는 다른 고객의 요청을 보내지 않도록 고객 번호별로 저장합니다. */
const storageKey = (userId: number) => `commerceops.pendingOrder.${userId}`;

function readPending(userId: number): PendingOrder | null {
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    const value = raw ? JSON.parse(raw) as PendingOrder : null;
    return value && typeof value.key === 'string' && Array.isArray(value.lines) ? value : null;
  } catch {
    return null;
  }
}

/** 배송지는 개인정보라 localStorage에 저장하지 않고 이 화면의 메모리에만 둡니다. 새로고침 뒤 재시도에는 다시 입력받습니다. */
type Address = { recipientName: string; phone: string; postalCode: string; address1: string; address2: string };
const EMPTY_ADDRESS: Address = { recipientName: '', phone: '', postalCode: '', address1: '', address2: '' };

// 카카오 우편번호 서비스(https://postcode.map.kakao.com/guide). 「주소 검색」을 누를 때 한 번만 불러옵니다.
const POSTCODE_SCRIPT = 'https://t1.kakaocdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';
type PostcodeData = { zonecode: string; userSelectedType: 'R' | 'J'; roadAddress: string; jibunAddress: string; autoRoadAddress: string; autoJibunAddress: string };
type PostcodeConstructor = new (options: { oncomplete: (data: PostcodeData) => void; width: string; height: string }) => { embed: (element: HTMLElement, options?: { q?: string }) => void };
let postcodeLoading: Promise<PostcodeConstructor> | null = null;

function loadPostcode(): Promise<PostcodeConstructor> {
  const ready = () => (window as unknown as { kakao?: { Postcode?: PostcodeConstructor } }).kakao?.Postcode;
  postcodeLoading ??= new Promise<PostcodeConstructor>((resolve, reject) => {
    const loaded = ready();
    if (loaded) return resolve(loaded);
    const script = document.createElement('script');
    script.src = POSTCODE_SCRIPT;
    script.async = true;
    script.onload = () => { const Postcode = ready(); if (Postcode) resolve(Postcode); else reject(new Error('postcode unavailable')); };
    script.onerror = () => reject(new Error('postcode load failed'));
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    postcodeLoading = null; // 다음에 누르면 다시 시도합니다.
    throw error;
  });
  return postcodeLoading;
}

/** 「판교역로166」처럼 도로명·지명과 번호를 붙여 쓴 입력은 띄워서 검색어로 넘깁니다(검색용, 입력값은 그대로). */
function postcodeQuery(text: string): string {
  return text.trim().replace(/([가-힣])(\d)/g, '$1 $2');
}

function AddressFields({ value, onChange, disabled }: { value: Address; onChange: (next: Address) => void; disabled: boolean }) {
  const [search, setSearch] = useState<'closed' | 'open' | 'failed'>('closed');
  // 검색을 열 때마다 1씩 늘려, 이미 열려 있어도 새 검색어로 다시 불러옵니다.
  const [request, setRequest] = useState(0);
  const query = useRef('');
  const target = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLInputElement>(null);
  // 검색 결과는 고객이 검색창을 연 뒤 입력한 값까지 반영해야 하므로 최신 값과 함수를 참조합니다.
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };

  useEffect(() => {
    if (search !== 'open') return;
    let active = true;
    loadPostcode().then((Postcode) => {
      if (!active || !target.current) return;
      target.current.replaceChildren();
      new Postcode({
        width: '100%',
        height: '100%',
        oncomplete: (data) => {
          const picked = data.userSelectedType === 'J' ? data.jibunAddress || data.autoJibunAddress : data.roadAddress || data.autoRoadAddress;
          latest.current.onChange({ ...latest.current.value, postalCode: data.zonecode, address1: picked || data.roadAddress || data.jibunAddress });
          setSearch('closed');
          detail.current?.focus();
        },
      }).embed(target.current, query.current ? { q: query.current } : undefined);
    }).catch(() => { if (active) setSearch('failed'); });
    return () => { active = false; };
  }, [search, request]);

  function openSearch() {
    query.current = postcodeQuery(latest.current.value.address1);
    setSearch('open');
    setRequest((n) => n + 1);
  }

  function searchOnEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return;
    // 기본 주소 칸의 Enter는 주문을 제출하지 않고 입력한 주소로 검색합니다. 한글 조합을 확정하는 Enter는 검색도 하지 않습니다.
    event.preventDefault();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    openSearch();
  }

  const field = (name: keyof Address, label: string, props: Record<string, unknown>) => (
    <label>
      {label}
      <input name={name} value={value[name]} disabled={disabled} onChange={(event) => onChange({ ...value, [name]: event.target.value })} {...props} />
    </label>
  );
  const open = search === 'open' && !disabled;
  return (
    <fieldset className="shipping-fields">
      <legend>배송지</legend>
      {field('recipientName', '받는 분', { required: true, maxLength: 50, autoComplete: 'name' })}
      {field('phone', '연락처', { required: true, inputMode: 'tel', maxLength: 13, autoComplete: 'tel', placeholder: '010-0000-0000' })}
      <div className="postcode-actions">
        <button type="button" disabled={disabled} aria-expanded={open} aria-controls="postcode-panel" onClick={() => (open ? setSearch('closed') : openSearch())}>
          {open ? '주소 검색 닫기' : '주소 검색'}
        </button>
      </div>
      {open && <div id="postcode-panel" className="postcode-panel" ref={target} />}
      {search === 'failed' && <p className="field-note" role="alert">주소 검색을 불러오지 못했습니다. 우편번호와 주소를 직접 입력해 주세요.</p>}
      {field('postalCode', '우편번호', { required: true, inputMode: 'numeric', pattern: '\\d{5}', maxLength: 5, autoComplete: 'postal-code' })}
      {field('address1', '주소', { required: true, maxLength: 200, autoComplete: 'address-line1', onKeyDown: searchOnEnter, enterKeyHint: 'search' })}
      <label>
        상세 주소(선택)
        <input ref={detail} name="address2" value={value.address2} disabled={disabled} onChange={(event) => onChange({ ...value, address2: event.target.value })} maxLength={100} autoComplete="address-line2" />
      </label>
    </fieldset>
  );
}

type View =
  | { state: 'idle' }
  | { state: 'sending' }
  | { state: 'unknown'; message: string }
  | { state: 'login'; message: string }
  /** 이 화면을 연 뒤 다른 계정으로 로그인되어 주문을 보내지 않음 */
  | { state: 'account' }
  | { state: 'rejected'; result: Extract<PlaceOrderResult, { kind: 'rejected' }> };

/**
 * 주문 버튼. 요청 키와 품목을 먼저 브라우저(localStorage)에 저장한 뒤 주문을 보냅니다.
 * 응답이 끊기면 저장한 요청이 남아 새로고침 뒤에도 같은 키·같은 품목으로 다시 확인할 수 있고,
 * API는 이미 저장된 주문이면 기존 주문을 돌려주며 재고를 더 예약하지 않습니다. 결과가 확정되면(주문됨, 또는 첫 전송의 거절) 저장한 요청을 지웁니다.
 */
export function CheckoutForm({ userId, lines, canOrder, summary, loginUrl }: {
  userId: number;
  /** 재시도가 401을 받았을 때 보여 줄 로그인 주소 */
  loginUrl: string;
  lines: CheckoutLine[];
  canOrder: boolean;
  /** 서버가 그린 장바구니 요약. 보류 요청이 있으면 숨깁니다. */
  summary: ReactNode;
}) {
  const [pending, setPending] = useState<PendingOrder | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState<View>({ state: 'idle' });
  const [address, setAddress] = useState<Address>(EMPTY_ADDRESS);
  // 이 화면에서 보낸 요청이면 배송지가 메모리에 있습니다. 새로고침 뒤의 보류 요청은 배송지를 다시 입력받습니다.
  const [addressFromThisPage, setAddressFromThisPage] = useState(false);

  function editAddress(next: Address) {
    setAddress(next);
    if (view.state === 'rejected') setView({ state: 'idle' });
  }

  useEffect(() => {
    setPending(readPending(userId));
    setLoaded(true);
  }, [userId]);

  function clearPending() {
    window.localStorage.removeItem(storageKey(userId));
    setPending(null);
  }

  /** retry: 이미 한 번 보낸(결과 미확인) 요청을 다시 보내는 경우. 이때의 거절(401·503 등)은 처음 요청의 결과를 확정하지 않으므로 요청을 보존합니다. */
  async function send(request: PendingOrder, retry: boolean) {
    setView({ state: 'sending' });
    let result: PlaceOrderResult;
    try {
      result = await placeOrder(userId, request.key, request.lines.map(({ sku, quantity, cartVersion }) => ({ sku, quantity, cartVersion })), address);
    } catch {
      // 화면 서버까지의 응답이 끊긴 경우입니다. 주문이 저장됐을 수 있습니다.
      result = { kind: 'unknown', message: '주문 결과를 확인하지 못했습니다. 같은 내용으로 다시 확인해 주세요.' };
    }
    if (result.kind === 'ok') {
      clearPending();
      window.location.assign(`/orders/${encodeURIComponent(result.orderNo)}?result=${result.replayed ? 'existing' : 'created'}`);
      return;
    }
    if (result.kind === 'rejected' && result.code === 'SHIPPING_ADDRESS_CHANGED' && result.orderNo) {
      // 같은 요청이 처음 입력한 배송지로 이미 저장되어 있습니다. 결과가 확정됐으므로 요청을 지우고 저장된 주문을 엽니다.
      clearPending();
      window.location.assign(`/orders/${encodeURIComponent(result.orderNo)}?result=address_kept`);
      return;
    }
    if (retry && result.kind === 'rejected') {
      // 재시도의 거절은 이번 확인 요청이 처리되지 않았다는 뜻일 뿐, 처음 보낸 요청의 결과는 여전히 모릅니다.
      // 그래서 요청을 지우지 않고 "저장되지 않았다"는 거절 문구도 보여 주지 않습니다. 버리기는 고객이 직접 고릅니다.
      if (result.status === 401) {
        // 세션이 끝나도 앞서 보낸 요청은 저장됐을 수 있습니다. 같은 고객이 다시 로그인하면 이 요청부터 같은 키로 확인합니다.
        // 요청은 고객 번호별로 저장하므로 다른 계정으로 로그인하면 보이지도, 보내지지도 않습니다.
        setView({ state: 'login', message: '로그인이 만료되어 주문 결과를 확인하지 못했습니다. 같은 계정으로 다시 로그인하면 이 요청을 이어서 확인할 수 있습니다.' });
      } else {
        setView({ state: 'unknown', message: `이번 확인 요청이 처리되지 않아(오류 ${result.status}) 처음 보낸 주문의 결과를 아직 모릅니다. 요청을 그대로 보관했으니 잠시 후 같은 내용으로 다시 확인해 주세요.` });
      }
      return;
    }
    if (result.kind === 'account_changed') {
      // 주문 API를 부르지 않았습니다. 요청은 화면을 연 고객 번호로 저장되어 있으므로 그대로 두고,
      // 그 고객이 다시 로그인하면 같은 키로 이어서 확인합니다. 현재 계정의 주문 화면에는 보이지 않습니다.
      setView({ state: 'account' });
      return;
    }
    if (result.kind === 'unknown') {
      setView({ state: 'unknown', message: result.message });
      return;
    }
    clearPending();
    setView({ state: 'rejected', result });
  }

  function startOrder(event: FormEvent) {
    event.preventDefault();
    setAddressFromThisPage(true);
    const request: PendingOrder = { key: crypto.randomUUID(), lines, createdAt: new Date().toISOString() };
    window.localStorage.setItem(storageKey(userId), JSON.stringify(request));
    setPending(request);
    void send(request, false);
  }

  if (!loaded) return <p className="field-note">주문 상태를 확인하는 중…</p>;
  const sending = view.state === 'sending';

  if (pending && view.state === 'account') {
    return (
      <section className="checkout-pending" aria-labelledby="pending-title">
        <h2 id="pending-title">로그인한 계정이 바뀌어 주문을 보내지 않았습니다</h2>
        <p role="alert">
          이 주문 화면을 연 뒤 다른 계정으로 로그인되었습니다. 다른 계정으로 주문되지 않도록 주문을 보내지 않았고,
          아래 요청은 이 화면을 연 계정에 그대로 보관했습니다.
        </p>
        <ul>
          {pending.lines.map((line) => <li key={line.sku}>{line.name} × {line.quantity}개</li>)}
        </ul>
        <ul>
          <li>원래 계정으로 계속하려면 <a href={loginUrl}>카카오로 다시 로그인</a>한 뒤 주문 화면을 다시 열어 주세요. 보관한 요청을 이어서 확인할 수 있습니다.</li>
          <li>지금 로그인한 계정으로 주문하려면 <a href="/checkout">주문 화면을 새로 열어</a> 그 계정의 장바구니로 주문해 주세요.</li>
        </ul>
      </section>
    );
  }

  if (pending) {
    return (
      <form className="checkout-pending" aria-labelledby="pending-title" onSubmit={(event) => { event.preventDefault(); void send(pending, true); }}>
        <h2 id="pending-title">{sending ? '주문을 보내는 중…' : '결과를 확인하지 못한 주문 요청이 있습니다'}</h2>
        {!sending && (
          <p role="alert">
            {view.state === 'unknown' || view.state === 'login' ? view.message : '이전 주문 요청의 결과를 받지 못했습니다.'}{' '}
            주문이 이미 저장됐을 수 있습니다. 아래 버튼은 같은 요청으로 다시 확인하므로, 이미 저장됐으면 그 주문을 열고 재고를 더 예약하지 않습니다.
          </p>
        )}
        <ul>
          {pending.lines.map((line) => <li key={line.sku}>{line.name} × {line.quantity}개</li>)}
        </ul>
        {view.state === 'login' && <p><a href={loginUrl}>카카오로 다시 로그인</a></p>}
        {!addressFromThisPage && (
          <p className="field-note">
            배송지는 개인정보라 브라우저에 저장하지 않았습니다. 처음 주문할 때 입력한 배송지를 다시 입력해 주세요.
            이미 저장된 주문과 배송지가 다르면 새 배송지는 반영하지 않고 저장된 주문을 보여 드립니다.
          </p>
        )}
        <AddressFields value={address} onChange={editAddress} disabled={sending} />
        <div className="checkout-actions">
          <button type="submit" disabled={sending}>
            {sending ? '확인 중…' : '같은 내용으로 다시 확인'}
          </button>
          {!sending && (
            <button type="button" className="secondary" onClick={() => { clearPending(); setView({ state: 'idle' }); }}>
              이 요청 버리기
            </button>
          )}
        </div>
        {!sending && <p className="field-note">요청을 버려도 이미 저장된 주문은 결제하지 않으면 30분 뒤 예약이 자동으로 풀립니다.</p>}
      </form>
    );
  }

  return (
    <>
      {summary}
      {lines.length > 0 && <form className="checkout-submit" onSubmit={startOrder}>
      <AddressFields value={address} onChange={editAddress} disabled={!canOrder} />
      {view.state === 'rejected' && (
        <div className="form-error" role="alert">
          <p>{view.result.message}</p>
          {view.result.items && (
            <ul>
              {view.result.items.map((item) => (
                <li key={item.sku}>
                  {lines.find((line) => line.sku === item.sku)?.name ?? item.sku}: 주문 {item.requested}개, 주문 가능 {item.available}개
                </li>
              ))}
            </ul>
          )}
          {view.result.status === 401 ? <p>다시 로그인한 뒤 주문해 주세요.</p>
            : view.result.status === 400 ? <p>입력한 배송지를 고친 뒤 다시 주문해 주세요. 주문은 저장되지 않았고 재고도 예약되지 않았습니다.</p>
            : view.result.status >= 500 ? <p>주문은 저장되지 않았습니다. <a href="/checkout">다시 시도</a></p>
              : <p><a href="/cart">장바구니에서 수량을 고친 뒤</a> 다시 주문해 주세요. 주문은 저장되지 않았고 재고도 예약되지 않았습니다.</p>}
        </div>
      )}
      <button type="submit" disabled={!canOrder || view.state === 'rejected'}>주문하기</button>
      </form>}
    </>
  );
}
