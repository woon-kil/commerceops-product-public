'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useForm } from 'react-hook-form';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Label } from '../../../components/ui/label';
import { loadStock, submitStockAdjustment } from './stock-actions';
import {
  settleSave, stockFormSchema, UNCONFIRMED_MESSAGE, type AdjustmentRequest, type AdjustOutcome, type SaveNotice, type StockFormInput,
  type StockFormValues, type StockSnapshot,
} from './stock-schema';
import './stock-panel.css';

type Props = { sku: string; initialRequestId: string; initial?: StockSnapshot };

const koreanTime = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Seoul' });
const signed = (delta: number) => (delta > 0 ? `+${delta}` : `${delta}`);

/** 재고 영역에서만 쓰는 QueryClient입니다. 쓰기는 자동 재시도·오프라인 대기 없이 누른 그때 한 번만 보냅니다. */
export function StockPanel(props: Props) {
  const [client] = useState(() => new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 },
      mutations: { retry: false, networkMode: 'always' },
    },
  }));
  return (
    <QueryClientProvider client={client}>
      <StockSection {...props} />
    </QueryClientProvider>
  );
}

function StockSection({ sku, initialRequestId, initial }: Props) {
  const queryClient = useQueryClient();
  const queryKey = ['admin-stock', sku];
  const stock = useQuery({
    queryKey,
    queryFn: async () => {
      const result = await loadStock(sku);
      if (!result.ok) throw new Error(result.message);
      return result.data;
    },
    initialData: initial,
  });
  const save = useMutation({ mutationFn: (input: AdjustmentRequest) => submitStockAdjustment(sku, input) });
  const form = useForm<StockFormInput, unknown, StockFormValues>({
    resolver: zodResolver(stockFormSchema),
    defaultValues: { delta: '', reason: '' },
  });
  const [requestId, setRequestId] = useState(initialRequestId);
  // 결과 미확인이면 보낸 내용을 그대로 고정합니다. 재시도는 폼이 아니라 이 값으로만 보냅니다.
  const [pendingRetry, setPendingRetry] = useState<AdjustmentRequest | null>(null);
  const [notice, setNotice] = useState<SaveNotice | null>(null);
  // 미확인 요청의 재시도가 거절된 사유입니다. 처음 요청의 미확인 안내와 따로 보여 줍니다.
  const [retryError, setRetryError] = useState<string | null>(null);
  // isPending은 다음 렌더에야 바뀌므로, 같은 틱의 두 번째 클릭은 이 잠금으로 막습니다.
  const sending = useRef(false);

  async function send(input: AdjustmentRequest, retrying: boolean) {
    if (sending.current) return;
    sending.current = true;
    let outcome: AdjustOutcome;
    try {
      outcome = await save.mutateAsync(input);
    } catch {
      // Server Action 응답을 받지 못했습니다. 서버에서 반영됐을 수 있습니다.
      outcome = { kind: 'unconfirmed', message: UNCONFIRMED_MESSAGE };
    } finally {
      sending.current = false;
    }
    const next = settleSave(input, retrying, outcome);
    setPendingRetry(next.pendingRetry);
    setNotice(next.notice);
    setRetryError(next.retryError);
    if (outcome.kind === 'applied') {
      setRequestId(outcome.nextRequestId);
      form.reset({ delta: '', reason: '' });
      await queryClient.refetchQueries({ queryKey });
    } else if (next.pendingRetry) {
      // 화면에는 실제로 보낸 값(사유는 앞뒤 공백을 지운 값)을 보여 줍니다.
      form.reset({ delta: String(next.pendingRetry.delta), reason: next.pendingRetry.reason });
    }
    // 처음 제출이 거절되면 반영되지 않았음이 확정입니다. 입력은 그대로 두고 고칠 수 있게 풉니다. 같은 식별자를 계속 씁니다.
  }

  const locked = pendingRetry !== null;
  const busy = save.isPending;
  // 보내는 중이거나 미확인이면 폼 제출(Enter 포함)로는 아무것도 보내지 않습니다. 미확인 재시도는 버튼의 고정값으로만 갑니다.
  const submitForm = form.handleSubmit((values) => send({ requestId, delta: values.delta, reason: values.reason }, false));
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    if (locked || busy || sending.current) {
      event.preventDefault();
      return;
    }
    return submitForm(event);
  };
  const errors = form.formState.errors;

  return (
    <div className="stock-ui grid max-w-[38rem] gap-4">
      <div className="flex items-baseline gap-2 text-foreground" aria-live="polite">
        <span>현재 재고</span>
        <strong className="text-xl" data-testid="current-stock">{stock.data ? `${stock.data.stock}개` : '—'}</strong>
        {stock.isFetching && <span className="text-sm text-muted-foreground">불러오는 중…</span>}
      </div>

      {notice?.kind === 'applied' && (
        <div role="status" className="rounded-lg border border-border bg-accent px-4 py-3 text-sm text-foreground">
          {notice.replayed ? '이미 반영된 요청을 확인했습니다' : '재고를 반영했습니다'}: {notice.adjustment.stockBefore}개 →{' '}
          <strong>{notice.adjustment.stockAfter}개</strong> ({signed(notice.adjustment.delta)}, {notice.adjustment.reason})
        </div>
      )}
      {(notice?.kind === 'unconfirmed' || notice?.kind === 'rejected') && (
        <div role="alert" className="rounded-lg border border-[#f0c4c4] bg-[#fdecec] px-4 py-3 text-sm text-destructive">
          {notice.message}
        </div>
      )}
      {retryError && (
        <div role="alert" data-testid="stock-retry-error" className="rounded-lg border border-[#e8d3a6] bg-[#fdf6e7] px-4 py-3 text-sm text-[#6b4a00]">
          {retryError}
        </div>
      )}
      {stock.isError && (
        <div role="alert" data-testid="stock-load-error" className="flex flex-wrap items-center gap-3 rounded-lg border border-[#e8d3a6] bg-[#fdf6e7] px-4 py-3 text-sm text-[#6b4a00]">
          <span>
            최신 재고·이력을 불러오지 못했습니다({stock.error.message}).
            {stock.data && ' 아래 재고와 이력은 이전에 불러온 값입니다.'}
            {notice?.kind === 'applied' && ' 위 저장 결과는 서버가 확인한 값입니다.'}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => stock.refetch()} disabled={stock.isFetching}>다시 불러오기</Button>
        </div>
      )}

      <form
        onSubmit={onSubmit}
        aria-label="재고 조정"
        noValidate
        className="grid gap-4 rounded-xl border border-border bg-background p-4 sm:p-6"
      >
        <div className="grid gap-1.5">
          <Label htmlFor="stock-delta">증감 수량</Label>
          <span className="text-sm text-muted-foreground">입고는 양수, 출고·폐기는 음수. 재고가 0 아래로 내려가면 거절됩니다.</span>
          <Input
            id="stock-delta"
            inputMode="numeric"
            autoComplete="off"
            readOnly={locked || busy}
            aria-invalid={errors.delta ? true : undefined}
            aria-describedby={errors.delta ? 'stock-delta-error' : undefined}
            className="max-w-[12rem]"
            {...form.register('delta')}
          />
          {errors.delta && <span id="stock-delta-error" className="text-sm text-destructive">{errors.delta.message}</span>}
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="stock-reason">조정 사유</Label>
          <Input
            id="stock-reason"
            autoComplete="off"
            placeholder="예: 입고 10개, 파손 폐기"
            readOnly={locked || busy}
            aria-invalid={errors.reason ? true : undefined}
            aria-describedby={errors.reason ? 'stock-reason-error' : undefined}
            {...form.register('reason')}
          />
          {errors.reason && <span id="stock-reason-error" className="text-sm text-destructive">{errors.reason.message}</span>}
        </div>
        {locked ? (
          <Button type="button" className="justify-self-start" disabled={busy} onClick={() => send(pendingRetry, true)}>
            {busy ? '확인 중…' : '같은 내용으로 다시 반영'}
          </Button>
        ) : (
          <Button type="submit" className="justify-self-start" disabled={busy}>{busy ? '반영 중…' : '재고 반영'}</Button>
        )}
      </form>

      <h2 className="section-title">최근 조정 이력</h2>
      {!stock.data ? (
        <span className="text-sm text-muted-foreground">{stock.isError ? '이력을 표시할 수 없습니다.' : '불러오는 중…'}</span>
      ) : stock.data.items.length === 0 ? (
        <span className="text-sm text-muted-foreground">아직 조정 이력이 없습니다.</span>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-background">
          <table className="w-full min-w-[36rem] border-collapse text-sm" aria-label="최근 재고 조정 이력">
            <thead className="bg-accent text-left">
              <tr>
                {['시각(한국)', '증감', '변경 전 → 후', '사유', '담당자'].map((label) => (
                  <th key={label} scope="col" className="px-3 py-2 font-semibold">{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {stock.data.items.map((item) => (
                <tr key={item.id} className="border-t border-border">
                  <td className="px-3 py-2 whitespace-nowrap">{koreanTime.format(new Date(item.createdAt))}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{signed(item.delta)}</td>
                  <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{item.stockBefore} → {item.stockAfter}</td>
                  <td className="px-3 py-2 break-all">{item.reason}</td>
                  <td className="px-3 py-2 whitespace-nowrap">관리자 #{item.adminUserId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
