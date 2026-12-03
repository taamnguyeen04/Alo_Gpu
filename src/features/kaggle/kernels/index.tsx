import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
  Bell,
  ExternalLink,
  Eye,
  FileCode,
  Loader2,
  Play,
  RotateCw,
  Rocket,
  Square,
  ThumbsUp,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import * as kaggleApi from '@/lib/kaggle-api'
import { useKaggleAutoRunnerStore } from '@/stores/kaggle-auto-runner-store'
import { useKaggleStore } from '@/stores/kaggle-store'
import type { KaggleKernel, KaggleRunProjectResult } from '@/lib/kaggle-types'
import { useKaggleAccounts, useKaggleKernels, useKaggleKernelStatuses } from '@/hooks/use-kaggle'
import { sendTestNotification } from '@/hooks/use-kaggle-status-watcher'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { KernelViewer } from './components/kernel-viewer'
import { NewRunDialog } from './components/new-run-dialog'
import { RunProjectDialog } from './components/run-project-dialog'

export function KaggleKernelsPage() {
  const navigate = useNavigate()
  const { data: accounts } = useKaggleAccounts()
  const currentAccountId = useKaggleStore((s) => s.currentAccountId)
  const setCurrentAccountId = useKaggleStore((s) => s.setCurrentAccountId)

  const managedAccounts = (accounts || []).filter((a) => a.source === 'managed')
  const activeAccount =
    managedAccounts.find((a) => a.id === (currentAccountId ?? '')) ??
    managedAccounts.find((a) => a.is_active_global) ??
    managedAccounts[0]

  const accountId = activeAccount?.id ?? null

  // Keep the shared store selection valid
  useEffect(() => {
    if (activeAccount && activeAccount.id !== currentAccountId) {
      setCurrentAccountId(activeAccount.id)
    }
  }, [activeAccount, currentAccountId, setCurrentAccountId])

  const {
    data: kernels,
    isLoading,
    error,
    refetch,
    isRefetching,
  } = useKaggleKernels(accountId || undefined)

  // Sort newest → oldest by Last Run (never-run kernels sink to the bottom)
  const sortedKernels = useMemo(
    () =>
      [...(kernels ?? [])].sort((a, b) => {
        const ka = a.last_run_time || ''
        const kb = b.last_run_time || ''
        if (!ka && !kb) return 0
        if (!ka) return 1
        if (!kb) return -1
        return kb.localeCompare(ka)
      }),
    [kernels]
  )

  // Only query statuses for kernels run within the last 7 days (or without timestamp)
  // Kernels older than 7 days have long finished and do not need extra API calls
  const recentKernelRefs = useMemo(() => {
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
    return sortedKernels
      .filter((k) => {
        if (!k.last_run_time) return true
        const parsed = Date.parse(k.last_run_time)
        if (isNaN(parsed)) return true
        return parsed >= sevenDaysAgo
      })
      .map((k) => k.ref)
  }, [sortedKernels])

  const { data: statuses, isLoading: isStatusLoading, refetch: refetchStatuses } = useKaggleKernelStatuses(
    accountId || undefined,
    recentKernelRefs
  )
  const statusMap = useMemo(() => {
    const map = new Map((statuses ?? []).map((s) => [s.kernel, s]))
    for (const k of sortedKernels) {
      if (!map.has(k.ref)) {
        map.set(k.ref, {
          kernel: k.ref,
          status: 'complete',
          failure_message: '',
        })
      }
    }
    return map
  }, [statuses, sortedKernels])

  const cancelTask = useKaggleAutoRunnerStore((s) => s.cancelTask)

  const activeKernels = useMemo(() => {
    return sortedKernels.filter((k) => {
      const st = (statusMap.get(k.ref)?.status || '').toLowerCase()
      return st.includes('running') || st.includes('queued')
    })
  }, [sortedKernels, statusMap])

  const handleStopKernel = async (kernelRef: string, kernelTitle?: string) => {
    // 1. If this kernel is in Auto-Runner, cancel that task
    const runnerTasks = useKaggleAutoRunnerStore.getState().tasks
    const slug = kernelRef.includes('/') ? kernelRef.split('/')[1] : kernelRef
    const matched = runnerTasks.filter(
      (t) =>
        t.kernelRef === kernelRef ||
        (t.command && t.command.includes(slug))
    )
    if (matched.length > 0) {
      for (const m of matched) {
        cancelTask(m.id)
      }
      toast.info(`Đã hủy tác vụ tương ứng trong Auto-Runner`)
    }

    // 2. Programmatically stop & release GPU on Kaggle directly inside the app
    if (!accountId) {
      toast.error('Không tìm thấy tài khoản để dừng kernel')
      return
    }

    const toastId = toast.loading(
      `Đang dừng kernel "${kernelTitle || kernelRef}" và giải phóng GPU...`
    )
    try {
      await kaggleApi.stopKaggleKernel(accountId, kernelRef)
      toast.success(
        `Đã dừng kernel "${kernelTitle || kernelRef}" và giải phóng GPU thành công!`,
        { id: toastId }
      )
      void refetch()
    } catch (err) {
      toast.error(`Không thể dừng kernel: ${err}`, { id: toastId })
    }
  }

  const formatStatus = (s: string) => {
    const raw = s.replace('KernelWorkerStatus.', '').toLowerCase()
    if (raw.includes('running')) {
      return {
        label: 'Running',
        variant: 'default' as const,
        className: 'bg-emerald-600 hover:bg-emerald-600 text-white gap-1.5',
        type: 'running' as const,
      }
    }
    if (raw.includes('queued')) {
      return {
        label: 'Queued',
        variant: 'secondary' as const,
        className: 'gap-1.5 text-muted-foreground',
        type: 'queued' as const,
      }
    }
    if (raw.includes('complete') || raw.includes('finished')) {
      return {
        label: 'Complete',
        variant: 'secondary' as const,
        className: 'bg-secondary text-secondary-foreground font-medium',
        type: 'complete' as const,
      }
    }
    if (raw.includes('cancel')) {
      return {
        label: 'Cancelled',
        variant: 'outline' as const,
        className:
          'text-amber-600 border-amber-500/30 bg-amber-50/50 dark:bg-amber-950/20 font-medium',
        type: 'cancelled' as const,
      }
    }
    if (raw.includes('error') || raw.includes('fail')) {
      return {
        label: 'Error',
        variant: 'destructive' as const,
        className: 'font-medium',
        type: 'error' as const,
      }
    }
    return {
      label: s.replace('KernelWorkerStatus.', '') || '—',
      variant: 'outline' as const,
      className: '',
      type: 'other' as const,
    }
  }

  const [selectedKernel, setSelectedKernel] = useState<KaggleKernel | null>(
    null
  )
  const [showNewRun, setShowNewRun] = useState(false)
  const [showRunProject, setShowRunProject] = useState(false)

  const handleRunSuccess = (result: KaggleRunProjectResult) => {
    setSelectedKernel({
      ref: result.kernel,
      title: result.title,
      author: '',
      last_run_time: '',
      total_votes: 0,
    })
    void refetch()
  }

  return (
    <>
      <Header fixed>
        <div className='flex items-center gap-2'>
          <Select
            value={activeAccount?.id ?? ''}
            onValueChange={setCurrentAccountId}
            disabled={managedAccounts.length === 0}
          >
            <SelectTrigger className='h-8 w-[190px]'>
              <SelectValue placeholder='Account' />
            </SelectTrigger>
            <SelectContent>
              {managedAccounts.map((a) => (
                <SelectItem key={a.id} value={a.id}>
                  {a.label || a.username || a.id}
                  {a.is_active_global ? ' •' : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className='flex items-center gap-2'>
          {activeKernels.length > 0 && (
            <Button
              variant='outline'
              size='sm'
              className='gap-1.5 border-destructive/60 text-destructive hover:bg-destructive/10 text-xs'
              onClick={() => {
                if (
                  confirm(
                    `Bạn có muốn dừng tất cả ${activeKernels.length} phiên đang chạy/đợi trên tài khoản này?`
                  )
                ) {
                  for (const ak of activeKernels) {
                    void handleStopKernel(ak.ref, ak.title)
                  }
                }
              }}
              title='Dừng các phiên đang chạy hoặc đợi GPU trên tài khoản này'
            >
              <Square className='h-3.5 w-3.5 fill-current' />
              <span>Dừng các phiên ({activeKernels.length})</span>
            </Button>
          )}
          <Button
            variant='outline'
            size='sm'
            onClick={() => void sendTestNotification()}
            title='Bật hoặc kiểm tra thông báo Windows khi kernel hoàn thành / gặp lỗi'
            className='text-xs'
          >
            <Bell className='mr-1.5 h-3.5 w-3.5 text-primary' />
            Thử thông báo Windows
          </Button>
          <Button
            variant='outline'
            size='sm'
            onClick={() => {
              void refetch()
              void refetchStatuses()
            }}
            disabled={isRefetching || isStatusLoading}
          >
            <RotateCw
              className={`mr-2 h-4 w-4 ${isRefetching || isStatusLoading ? 'animate-spin' : ''}`}
            />
            Refresh
          </Button>
          <Button
            variant='outline'
            size='sm'
            onClick={() => setShowNewRun(true)}
            disabled={!accountId}
          >
            <Play className='mr-2 h-4 w-4' />
            New Run
          </Button>
          <Button
            size='sm'
            onClick={() => setShowRunProject(true)}
            disabled={!accountId}
          >
            <Rocket className='mr-2 h-4 w-4' />
            Run Project
          </Button>
          <Button
            size='sm'
            className='bg-emerald-600 hover:bg-emerald-700 text-white gap-1.5'
            onClick={() => navigate({ to: '/kaggle/auto-runner' as any })}
            title='Mở hàng đợi tự động chạy đa tài khoản Kaggle'
          >
            <Zap className='h-3.5 w-3.5 fill-current' />
            Auto Runner 🚀
          </Button>
        </div>
      </Header>

      <Main>
        <div className='mb-6'>
          <h1 className='text-2xl font-bold tracking-tight'>Kaggle Kernels</h1>
          <p className='text-muted-foreground'>
            Run your models on Kaggle GPU — notebooks live in{' '}
            {activeAccount?.username || 'your'}'s Code section
          </p>
        </div>

        {/* Loading State */}
        {isLoading && (
          <div className='space-y-4'>
            {[...Array(5)].map((_, i) => (
              <Skeleton key={i} className='h-14 w-full' />
            ))}
          </div>
        )}

        {/* Error state */}
        {!isLoading && error && (
          <Card>
            <CardContent className='flex flex-col items-center justify-center py-10'>
              <FileCode className='mb-4 h-12 w-12 text-muted-foreground' />
              <h3 className='mb-2 text-lg font-semibold'>
                Failed to list kernels
              </h3>
              <p className='max-w-xl text-center text-sm break-all text-muted-foreground'>
                {String(error)}
              </p>
            </CardContent>
          </Card>
        )}

        {/* Kernels Table */}
        {!isLoading && !error && kernels && (
          <Card>
            <CardContent className='p-0'>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Title</TableHead>
                    <TableHead>Last Run</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Votes</TableHead>
                    <TableHead className='text-right'>Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sortedKernels.map((k) => (
                    <TableRow key={k.ref}>
                      <TableCell>
                        <div className='flex items-center gap-2'>
                          <div className='min-w-0'>
                            <div className='flex items-center gap-1.5 font-medium'>
                              <span className='truncate' title={k.title}>
                                {k.title || k.ref}
                              </span>
                              <a
                                href={`https://www.kaggle.com/code/${k.ref}`}
                                target='_blank'
                                rel='noreferrer'
                                className='text-muted-foreground hover:text-primary'
                                title='Open on Kaggle'
                              >
                                <ExternalLink className='h-3.5 w-3.5' />
                              </a>
                            </div>
                            <div className='text-sm text-muted-foreground'>
                              {k.ref}
                            </div>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className='text-muted-foreground'>
                        {k.last_run_time || '—'}
                      </TableCell>
                      <TableCell>
                        {(() => {
                          const st = statusMap.get(k.ref)
                          if (!st || !st.status || st.status === 'unknown') {
                            if (isStatusLoading || !statuses) {
                              return (
                                <span className='inline-flex items-center gap-1.5 text-xs text-muted-foreground'>
                                  <Loader2 className='h-3 w-3 animate-spin text-muted-foreground' />
                                  <span className='text-[11px]'>Checking...</span>
                                </span>
                              )
                            }
                            return (
                              <span className='text-sm text-muted-foreground'>
                                —
                              </span>
                            )
                          }
                          const info = formatStatus(st.status)
                          return (
                            <Badge
                              variant={info.variant}
                              className={info.className}
                            >
                              {info.type === 'running' && (
                                <span className='relative flex h-2 w-2'>
                                  <span className='absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75'></span>
                                  <span className='relative inline-flex h-2 w-2 rounded-full bg-white'></span>
                                </span>
                              )}
                              {info.type === 'queued' && (
                                <Loader2 className='h-3 w-3 animate-spin' />
                              )}
                              {info.label}
                            </Badge>
                          )
                        })()}
                      </TableCell>
                      <TableCell>
                        {k.total_votes > 0 ? (
                          <span className='flex items-center gap-1 text-sm'>
                            <ThumbsUp className='h-3.5 w-3.5 text-muted-foreground' />
                            {k.total_votes}
                          </span>
                        ) : (
                          <span className='text-sm text-muted-foreground'>
                            —
                          </span>
                        )}
                      </TableCell>
                      <TableCell className='text-right'>
                        <div className='flex items-center justify-end gap-1'>
                          {(() => {
                            const st = statusMap.get(k.ref)
                            const rawStatus = (st?.status || '').toLowerCase()
                            const isActive =
                              rawStatus.includes('running') ||
                              rawStatus.includes('queued')
                            if (!isActive) return null

                            return (
                              <Button
                                variant='outline'
                                size='sm'
                                className='h-8 text-destructive border-destructive/40 hover:bg-destructive/10 gap-1 text-xs'
                                title='Dừng / Hủy phiên chạy này'
                                onClick={() => handleStopKernel(k.ref, k.title)}
                              >
                                <Square className='h-3.5 w-3.5 fill-current' />
                                <span>Dừng</span>
                              </Button>
                            )
                          })()}
                          <Button
                            variant='outline'
                            size='sm'
                            className='h-8'
                            title='Log & output'
                            onClick={() => setSelectedKernel(k)}
                          >
                            <Eye className='mr-1.5 h-4 w-4' />
                            Log
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}

        {/* Empty State */}
        {!isLoading && !error && kernels && kernels.length === 0 && (
          <Card>
            <CardContent className='flex flex-col items-center justify-center py-12'>
              <FileCode className='mb-4 h-12 w-12 text-muted-foreground' />
              <h3 className='mb-2 text-lg font-semibold'>No kernels yet</h3>
              <p className='mb-4 max-w-md text-center text-muted-foreground'>
                Create a run from a local notebook/script folder — Kaggle will
                execute it on GPU and the log + output will show up here.
              </p>
              <Button
                size='sm'
                onClick={() => setShowNewRun(true)}
                disabled={!accountId}
              >
                {activeAccount ? null : (
                  <Loader2 className='mr-2 h-4 w-4 animate-spin' />
                )}
                <Play className='mr-2 h-4 w-4' />
                New Run
              </Button>
            </CardContent>
          </Card>
        )}

        {/* No accounts hint */}
        {!isLoading && managedAccounts.length === 0 && (
          <div className='mt-4 flex justify-center'>
            <Badge variant='secondary'>
              Add a Kaggle account first (Accounts page)
            </Badge>
          </div>
        )}
      </Main>

      <KernelViewer
        key={selectedKernel?.ref ?? 'none'}
        open={!!selectedKernel}
        onOpenChange={(open) => {
          if (!open) setSelectedKernel(null)
        }}
        accountId={accountId}
        kernelRef={selectedKernel?.ref ?? null}
        title={selectedKernel?.title ?? ''}
      />

      <NewRunDialog
        open={showNewRun}
        onOpenChange={setShowNewRun}
        accountId={accountId}
        /* refresh after pushes */
        onPushed={() => void refetch()}
      />

      <RunProjectDialog
        open={showRunProject}
        onOpenChange={setShowRunProject}
        accountId={accountId}
        onRunSuccess={handleRunSuccess}
      />
    </>
  )
}
