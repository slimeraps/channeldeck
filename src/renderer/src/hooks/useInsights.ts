import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { InsightFormat, InsightWindow } from '@shared/schemas/insights'
import { invoke } from '@renderer/lib/ipc'

function insightsKey(accountId: number | null, format: InsightFormat, window: InsightWindow) {
  return ['insights', accountId, format, window] as const
}

/** Best vs worst videos of one channel. Main caches it for an hour. */
export function useInsights(
  accountId: number | null,
  format: InsightFormat,
  window: InsightWindow
) {
  return useQuery({
    queryKey: insightsKey(accountId, format, window),
    queryFn: () => invoke('insights:report', { accountId: accountId as number, format, window }),
    enabled: accountId !== null,
    staleTime: 10 * 60_000,
    retry: false
  })
}

/** Skips main's cache and reads the channel again. */
export function useRefreshInsights() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { accountId: number; format: InsightFormat; window: InsightWindow }) =>
      invoke('insights:report', { ...input, refresh: true }),
    onSuccess: (report, input) =>
      qc.setQueryData(insightsKey(input.accountId, input.format, input.window), report),
    onError: (error) => toast.error(error.message)
  })
}
