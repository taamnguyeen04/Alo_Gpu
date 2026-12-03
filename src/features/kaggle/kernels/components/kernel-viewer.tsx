import { useEffect, useMemo, useRef, useState } from 'react'
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog'
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  File,
  Folder,
  FolderOpen,
  Home,
  Layers,
  Loader2,
  RefreshCw,
  Square,
} from 'lucide-react'
import { toast } from 'sonner'
import * as kaggleApi from '@/lib/kaggle-api'
import { useQueryClient } from '@tanstack/react-query'
import { useKaggleAutoRunnerStore } from '@/stores/kaggle-auto-runner-store'
import {
  kaggleKeys,
  useDownloadKaggleKernelOutput,
  useDownloadKaggleFullLog,
  useKaggleKernelFiles,
  useKaggleKernelLogs,
  useKaggleKernelStatus,
  useKaggleKernelVersions,
} from '@/hooks/use-kaggle'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

type KernelViewerProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  accountId: string | null
  kernelRef: string | null
  title: string
}

const RUNNING_STATES = [
  'running',
  'queued',
  'cancelrequested',
  'cancelacknowledged',
]

type LogEntry = { stream: string; time: number; data: string }

interface OutputFileItem {
  name: string
  fullPath: string
  type: 'directory' | 'file'
  size: string
  creation_date?: string
  count?: number
}

// Super-long entries (e.g. the base64 runner blob Kaggle appends to script
// kernels) drown the useful tail — cap their display.
const MAX_ENTRY_CHARS = 800

/**
 * Parse kernel logs from various Kaggle midtier formats:
 * 1) Full JSON array [{stream_name, time, data}, ...] from midtier SSE reader
 * 2) Line-delimited JSON entries
 * 3) Plain text CLI lines fallback
 */
function parseKernelLog(raw: string): LogEntry[] {
  if (!raw || !raw.trim() || raw.trim() === '[]') return []

  // Handle rate-limit 429 error payloads gracefully
  if (
    raw.includes('"code":429') ||
    raw.includes('"code": 429') ||
    raw.includes('Too many requests')
  ) {
    return [
      {
        stream: 'stderr',
        time: 0,
        data: '⚠️ Kaggle API tạm thời đạt giới hạn tần suất (429: Too many requests). Vui lòng đợi 3-5 giây rồi bấm Reload để thử lại.',
      },
    ]
  }

  // 1. Try parsing full JSON array directly (e.g. from Python midtier SSE stream)
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start !== -1 && end > start) {
    try {
      const arr = JSON.parse(raw.slice(start, end + 1))
      if (Array.isArray(arr)) {
        if (arr.length === 0) return []
        const entries: LogEntry[] = []
        for (const o of arr) {
          if (!o) continue
          if (typeof o === 'object' && 'code' in o && (o as { code?: number }).code === 429) {
            continue
          }
          let data =
            typeof o.data === 'string'
              ? o.data
              : typeof o === 'string'
              ? o
              : JSON.stringify(o)
          data = data.replace(/\n$/, '')
          if (data.length > MAX_ENTRY_CHARS) {
            data =
              data.slice(0, MAX_ENTRY_CHARS) +
              ` … [${data.length.toLocaleString()} chars truncated]`
          }
          entries.push({
            stream: (o.stream_name ?? o.stream ?? 'stdout').toString(),
            time: typeof o.time === 'number' ? o.time : 0,
            data,
          })
        }
        if (entries.length > 0) {
          // Chronological order: from earliest (top) to latest (bottom) like Kaggle
          return entries.sort((a, b) => a.time - b.time)
        }
      }
    } catch {
      // Fallback to line-by-line below
    }

    // 2. Line-by-line JSON parsing within [ ... ]
    const entries: LogEntry[] = []
    for (const line of raw.slice(start, end + 1).split('\n')) {
      const t = line.trim()
      if (!t.startsWith('{')) continue
      try {
        const o = JSON.parse(t) as {
          stream_name?: string
          time?: number
          data?: string
          code?: number
        }
        if (o.code === 429) continue
        if (typeof o.data !== 'string') continue
        let data = o.data.replace(/\n$/, '')
        if (data.length > MAX_ENTRY_CHARS) {
          data =
            data.slice(0, MAX_ENTRY_CHARS) +
            ` … [${data.length.toLocaleString()} chars truncated]`
        }
        entries.push({
          stream: o.stream_name ?? 'stdout',
          time: typeof o.time === 'number' ? o.time : 0,
          data,
        })
      } catch {
        // skip malformed lines
      }
    }
    if (entries.length > 0) {
      // Chronological order: from earliest (top) to latest (bottom) like Kaggle
      return entries.sort((a, b) => a.time - b.time)
    }
  }

  // 3. Fallback: plain text output lines (e.g. CLI errors or pure stdout)
  const lines = raw.split('\n')
  const textEntries: LogEntry[] = []
  let idx = 0
  for (const line of lines) {
    const t = line.trim()
    if (!t || t === '[]' || t.startsWith('Warning:')) continue
    textEntries.push({
      stream: 'stdout',
      time: idx++,
      data: line,
    })
  }
  // Chronological order (earliest at top, latest at bottom)
  return textEntries
}

export function KernelViewer({
  open,
  onOpenChange,
  accountId,
  kernelRef,
  title,
}: KernelViewerProps) {
  const [tab, setTab] = useState<'log' | 'output'>('log')
  const [outDir, setOutDir] = useState<string | null>(null)
  const [currentPath, setCurrentPath] = useState<string>('')
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const [logSortOrder, setLogSortOrder] = useState<'asc' | 'desc'>('asc')
  const [autoScroll, setAutoScroll] = useState<boolean>(true)
  const logContainerRef = useRef<HTMLPreElement>(null)
  const downloadMutation = useDownloadKaggleKernelOutput()
  const downloadFullLogMutation = useDownloadKaggleFullLog()

  // Reset version & directory state when switching kernels
  useEffect(() => {
    setCurrentPath('')
    setSelectedVersion(null)
  }, [kernelRef, open])

  // Query all versions for this kernel
  const versionsQuery = useKaggleKernelVersions(
    accountId ?? undefined,
    kernelRef ?? undefined,
    { enabled: open }
  )
  const versions = versionsQuery.data ?? []

  // Active version info
  const activeVersionObj = useMemo(() => {
    if (!versions.length) return null
    if (selectedVersion === null) return versions[0]
    return (
      versions.find((v) => v.version_number === selectedVersion) ?? versions[0]
    )
  }, [versions, selectedVersion])

  const isLatestSelected = activeVersionObj?.is_current ?? true

  // Effective kernel reference (with /version if older version selected)
  const effectiveKernelRef = useMemo(() => {
    if (!kernelRef) return null
    if (selectedVersion && !isLatestSelected) {
      return `${kernelRef}/${selectedVersion}`
    }
    return kernelRef
  }, [kernelRef, selectedVersion, isLatestSelected])

  // Poll live status only when latest version is selected
  const { data: liveStatus } = useKaggleKernelStatus(
    accountId ?? undefined,
    kernelRef ?? undefined,
    {
      enabled: open && isLatestSelected,
      refetchInterval: (query) => {
        const st = (
          (query as { state?: { data?: { status?: string } } }).state?.data
            ?.status ?? ''
        ).toLowerCase()
        return st && RUNNING_STATES.some((s) => st.includes(s)) ? 5000 : false
      },
    }
  )

  const isRunning =
    isLatestSelected &&
    !!liveStatus &&
    RUNNING_STATES.some((s) => liveStatus.status.toLowerCase().includes(s))

  // Invalidate logs when run finishes
  const queryClient = useQueryClient()
  const liveStatusState = liveStatus?.status ?? ''
  useEffect(() => {
    const st = liveStatusState.toLowerCase()
    const terminal =
      st.includes('complete') ||
      st.includes('error') ||
      st.includes('cancelled') ||
      st.includes('aborted')
    if (terminal) {
      void queryClient.invalidateQueries({
        queryKey: kaggleKeys.kernelLogs(
          accountId ?? undefined,
          effectiveKernelRef ?? undefined
        ),
      })
    }
  }, [liveStatusState, queryClient, accountId, effectiveKernelRef])

  const logsQuery = useKaggleKernelLogs(
    accountId ?? undefined,
    effectiveKernelRef ?? undefined,
    {
      enabled: open && tab === 'log',
      refetchInterval: isLatestSelected && isRunning ? 5000 : false,
    }
  )

  const filesQuery = useKaggleKernelFiles(
    accountId ?? undefined,
    effectiveKernelRef ?? undefined,
    { enabled: open && tab === 'output' }
  )

  const logText = logsQuery.data ?? ''
  const logEntries = useMemo(() => parseKernelLog(logText), [logText])
  const displayedLogEntries = useMemo(() => {
    if (logSortOrder === 'desc') {
      return [...logEntries].reverse()
    }
    return logEntries
  }, [logEntries, logSortOrder])

  const logTextSorted = useMemo(
    () =>
      displayedLogEntries
        .map((e) =>
          e.stream.startsWith('err') ? `[stderr] ${e.data}` : e.data
        )
        .join('\n'),
    [displayedLogEntries]
  )

  // Auto-scroll to bottom as new logs stream in (for chronological view)
  useEffect(() => {
    if (autoScroll && logContainerRef.current && logSortOrder === 'asc') {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight
    }
  }, [logTextSorted, autoScroll, open, tab, logSortOrder])

  const handleCopyLog = async () => {
    try {
      await navigator.clipboard.writeText(logTextSorted)
      toast.success('Log copied to clipboard')
    } catch (e) {
      toast.error(`Failed to copy: ${e}`)
    }
  }

  const handleDownloadLog = async () => {
    if (!accountId || !effectiveKernelRef) return
    const rawName = (kernelRef || 'kaggle_kernel').replace(/[/\\?%*:|"<>]/g, '_')
    const verSuffix = activeVersionObj?.version_number ? `_v${activeVersionObj.version_number}` : ''
    const defaultName = `${rawName}${verSuffix}_full_log.txt`

    try {
      const targetPath = await saveDialog({
        defaultPath: defaultName,
        filters: [{ name: 'Log text (*.txt, *.log)', extensions: ['txt', 'log'] }],
        title: 'Lưu full log từ server Kaggle về máy',
      })
      if (!targetPath) return

      toast.loading('Đang tải full log từ server Kaggle...', { id: 'download-log' })
      const res = await downloadFullLogMutation.mutateAsync({
        accountId,
        kernel: effectiveKernelRef,
        destinationPath: targetPath,
      })
      toast.dismiss('download-log')
      toast.success(
        `Đã tải full log thành công (${res.lines.toLocaleString()} dòng, ${(res.bytes / 1024).toFixed(1)} KB)!`,
        {
          description: targetPath,
          duration: 9000,
          action: {
            label: 'Mở file',
            onClick: () => {
              void kaggleApi.openPathInSystem(targetPath)
            },
          },
        }
      )
    } catch (err) {
      toast.dismiss('download-log')
      // Fallback: local blob download if logTextSorted exists in viewer
      if (logTextSorted && logTextSorted.trim()) {
        try {
          const blob = new Blob([logTextSorted], { type: 'text/plain;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = defaultName
          document.body.appendChild(a)
          a.click()
          document.body.removeChild(a)
          URL.revokeObjectURL(url)
          toast.success(`Đã tải log qua trình duyệt (${logEntries.length.toLocaleString()} dòng)!`)
          return
        } catch {
          // ignore
        }
      }
      toast.error(`Không thể tải full log: ${err}`)
    }
  }

  const pickFolder = async () => {
    const picked = await openDialog({
      multiple: false,
      directory: true,
      title: 'Choose download folder',
    })
    if (typeof picked === 'string') {
      setOutDir(picked)
      return picked
    }
    return null
  }

  const handleDownload = async (file?: string) => {
    if (!accountId || !effectiveKernelRef) return
    let dir = outDir
    if (!dir) {
      const picked = await pickFolder()
      if (!picked) {
        toast.info('Choose a download folder first')
        return picked
      }
      dir = picked
    }
    try {
      const msg = await downloadMutation.mutateAsync({
        accountId,
        kernel: effectiveKernelRef,
        file,
        path: dir,
      })
      toast.success(msg || 'Output downloaded')
    } catch (e) {
      toast.error(`Download failed: ${e}`)
    }
  }

  const handleCopyPath = (path: string) => {
    navigator.clipboard.writeText(path)
    toast.success('Path copied to clipboard')
  }

  const formatViewerStatus = (s: string) => {
    const raw = s.replace('KernelWorkerStatus.', '').toLowerCase()
    if (raw.includes('running')) {
      return {
        label: 'Running',
        variant: 'default' as const,
        className: 'bg-emerald-600 hover:bg-emerald-600 text-white gap-1.5',
        type: 'running' as const,
        description: 'Kernel đang chạy trên GPU Kaggle.',
      }
    }
    if (raw.includes('queued')) {
      return {
        label: 'Queued',
        variant: 'secondary' as const,
        className: 'gap-1.5',
        type: 'queued' as const,
        description: 'Kernel đang chờ tài nguyên GPU trong hàng đợi.',
      }
    }
    if (raw.includes('complete') || raw.includes('finished')) {
      return {
        label: 'Complete',
        variant: 'secondary' as const,
        className: 'bg-secondary text-secondary-foreground font-medium',
        type: 'complete' as const,
        description: 'Chạy hoàn tất thành công. File output đã sẵn sàng.',
      }
    }
    if (raw.includes('cancel')) {
      return {
        label: 'Cancelled',
        variant: 'outline' as const,
        className:
          'text-amber-600 border-amber-500/30 bg-amber-50/50 dark:bg-amber-950/20 font-medium',
        type: 'cancelled' as const,
        description: 'Kernel đã bị hủy (Cancelled).',
      }
    }
    if (raw.includes('error') || raw.includes('fail')) {
      return {
        label: 'Error',
        variant: 'destructive' as const,
        className: 'font-medium',
        type: 'error' as const,
        description: 'Kernel gặp lỗi trong quá trình thực thi.',
      }
    }
    return {
      label: s.replace('KernelWorkerStatus.', '') || 'Unknown',
      variant: 'outline' as const,
      className: '',
      type: 'other' as const,
      description: '',
    }
  }

  const currentStatusString = isLatestSelected
    ? liveStatus?.status ?? activeVersionObj?.status ?? ''
    : activeVersionObj?.status ?? ''
  const statusInfo = currentStatusString
    ? formatViewerStatus(currentStatusString)
    : null

  // Virtual folder navigation for Output files (like Modal VolumeBrowser)
  const currentItems = useMemo<OutputFileItem[]>(() => {
    const rawFiles = filesQuery.data ?? []
    if (rawFiles.length === 0) return []

    // Normalize slashes
    const normalized = rawFiles.map((f) => ({
      ...f,
      name: f.name.replace(/\\/g, '/').replace(/^\/+/, ''),
    }))

    const prefix = currentPath
      ? currentPath.endsWith('/')
        ? currentPath
        : `${currentPath}/`
      : ''

    const dirMap = new Map<string, { fullPath: string; count: number }>()
    const fileList: OutputFileItem[] = []

    for (const f of normalized) {
      if (prefix && !f.name.startsWith(prefix)) {
        continue
      }
      const remainder = prefix ? f.name.slice(prefix.length) : f.name
      const slashIndex = remainder.indexOf('/')

      if (slashIndex !== -1) {
        // Subdirectory directly under currentPath
        const dirName = remainder.slice(0, slashIndex)
        const fullDirPath = prefix ? `${prefix}${dirName}` : dirName
        const existing = dirMap.get(dirName)
        if (existing) {
          existing.count += 1
        } else {
          dirMap.set(dirName, { fullPath: fullDirPath, count: 1 })
        }
      } else {
        // Direct file under currentPath
        fileList.push({
          name: remainder,
          fullPath: f.name,
          type: 'file',
          size: f.size || '—',
          creation_date: f.creation_date,
        })
      }
    }

    const dirList: OutputFileItem[] = Array.from(dirMap.entries())
      .map(([name, info]) => ({
        name,
        fullPath: info.fullPath,
        type: 'directory' as const,
        size: `${info.count} file${info.count === 1 ? '' : 's'}`,
        count: info.count,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))

    fileList.sort((a, b) => a.name.localeCompare(b.name))

    return [...dirList, ...fileList]
  }, [filesQuery.data, currentPath])

  const handleNavigateBack = () => {
    if (!currentPath) return
    const parts = currentPath.split('/')
    parts.pop()
    setCurrentPath(parts.join('/'))
  }

  const breadcrumbs = useMemo(() => {
    if (!currentPath) return []
    const parts = currentPath.split('/')
    return parts.map((part, index) => ({
      name: part,
      path: parts.slice(0, index + 1).join('/'),
    }))
  }, [currentPath])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='flex h-[95vh] w-full max-w-[95vw] flex-col overflow-hidden p-4 sm:max-w-[95vw] md:p-6'>
        <DialogHeader className='shrink-0'>
          <DialogTitle className='flex flex-wrap items-center gap-2'>
            <span className='truncate' title={title || kernelRef || undefined}>
              {title || kernelRef}
            </span>
            {statusInfo && (
              <Badge
                variant={statusInfo.variant}
                className={statusInfo.className}
              >
                {statusInfo.type === 'running' && (
                  <span className='relative flex h-2 w-2'>
                    <span className='absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75'></span>
                    <span className='relative inline-flex h-2 w-2 rounded-full bg-white'></span>
                  </span>
                )}
                {statusInfo.type === 'queued' && (
                  <Loader2 className='h-3 w-3 animate-spin' />
                )}
                {statusInfo.label}
              </Badge>
            )}
            {kernelRef && (
              <a
                href={`https://www.kaggle.com/code/${kernelRef}`}
                target='_blank'
                rel='noreferrer'
                className='text-muted-foreground hover:text-primary'
                title='Open on Kaggle'
              >
                <ExternalLink className='h-4 w-4' />
              </a>
            )}
            {isRunning && kernelRef && (
              <Button
                variant='destructive'
                size='sm'
                className='h-6 text-xs gap-1 ml-auto shrink-0'
                onClick={async () => {
                  const runnerTasks = useKaggleAutoRunnerStore.getState().tasks
                  const slug = kernelRef.includes('/') ? kernelRef.split('/')[1] : kernelRef
                  const matched = runnerTasks.filter(
                    (t) => t.kernelRef === kernelRef || (t.command && t.command.includes(slug))
                  )
                  for (const m of matched) {
                    useKaggleAutoRunnerStore.getState().cancelTask(m.id)
                  }
                  if (accountId) {
                    const toastId = toast.loading('Đang dừng phiên và giải phóng GPU trên Kaggle...')
                    try {
                      await kaggleApi.stopKaggleKernel(accountId, kernelRef)
                      toast.success(
                        `Đã dừng phiên "${kernelRef}" và giải phóng GPU thành công!`,
                        { id: toastId }
                      )
                      void queryClient.invalidateQueries({
                        queryKey: kaggleKeys.kernels(accountId),
                      })
                      void queryClient.invalidateQueries({
                        queryKey: kaggleKeys.kernelStatus(accountId, kernelRef),
                      })
                    } catch (err) {
                      toast.error(`Không thể dừng phiên: ${err}`, { id: toastId })
                    }
                  } else {
                    toast.info('Đã hủy tác vụ Auto-Runner')
                  }
                }}
                title='Dừng phiên đang chạy này và giải phóng GPU'
              >
                <Square className='h-3 w-3 fill-current' />
                <span>Dừng phiên (Giải phóng GPU)</span>
              </Button>
            )}
          </DialogTitle>
          <DialogDescription className='font-mono text-xs flex items-center gap-2'>
            <span>{kernelRef}</span>
            {isRunning && (
              <span className='text-emerald-600 font-medium'>
                • Live polling status 5s
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        {/* Version switcher bar */}
        <div className='flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/20 p-2.5 text-xs'>
          <div className='flex items-center gap-2 flex-wrap'>
            <div className='flex items-center gap-1.5 font-medium text-muted-foreground'>
              <Layers className='h-3.5 w-3.5 text-primary' />
              <span>Phiên bản:</span>
            </div>
            {versionsQuery.isLoading ? (
              <div className='flex items-center gap-1.5 text-muted-foreground'>
                <Loader2 className='h-3 w-3 animate-spin' />
                <span>Đang tải versions...</span>
              </div>
            ) : versions.length > 0 ? (
              <div className='flex items-center gap-1.5'>
                <Select
                  value={String(
                    activeVersionObj?.version_number ?? versions[0]?.version_number ?? 1
                  )}
                  onValueChange={(val) => {
                    setSelectedVersion(Number(val))
                    setCurrentPath('')
                  }}
                >
                  <SelectTrigger className='h-7 w-[260px] text-xs bg-background'>
                    <SelectValue placeholder='Chọn version' />
                  </SelectTrigger>
                  <SelectContent>
                    {versions.map((ver) => {
                      const vs = formatViewerStatus(
                        ver.is_current ? (liveStatus?.status ?? ver.status) : ver.status
                      )
                      return (
                        <SelectItem
                          key={ver.version_number}
                          value={String(ver.version_number)}
                          className='text-xs'
                        >
                          <div className='flex items-center justify-between gap-3 w-full'>
                            <span className='font-medium'>{ver.title}</span>
                            <Badge
                              variant={vs.variant}
                              className={`text-[10px] px-1.5 py-0 h-4 shrink-0 ${vs.className}`}
                            >
                              {vs.label}
                            </Badge>
                          </div>
                        </SelectItem>
                      )
                    })}
                  </SelectContent>
                </Select>
                <Button
                  variant='ghost'
                  size='icon'
                  className='h-7 w-7'
                  onClick={() => void versionsQuery.refetch()}
                  title='Làm mới danh sách phiên bản'
                  disabled={versionsQuery.isFetching}
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${
                      versionsQuery.isFetching ? 'animate-spin' : ''
                    }`}
                  />
                </Button>
              </div>
            ) : (
              <div className='flex items-center gap-2'>
                <span className='text-muted-foreground'>Version 1 (mặc định)</span>
                <Button
                  variant='ghost'
                  size='icon'
                  className='h-7 w-7'
                  onClick={() => void versionsQuery.refetch()}
                  title='Thử lại tải danh sách phiên bản'
                >
                  <RefreshCw className='h-3.5 w-3.5' />
                </Button>
              </div>
            )}
          </div>

          {activeVersionObj && (
            <div className='flex items-center gap-2'>
              <span className='text-muted-foreground'>Trạng thái version:</span>
              {(() => {
                const vs = formatViewerStatus(
                  isLatestSelected
                    ? liveStatus?.status ?? activeVersionObj.status
                    : activeVersionObj.status
                )
                return (
                  <Badge variant={vs.variant} className={vs.className}>
                    {vs.label}
                  </Badge>
                )
              })()}
              {activeVersionObj.created_at && (
                <span className='text-[11px] text-muted-foreground'>
                  ({activeVersionObj.created_at})
                </span>
              )}
            </div>
          )}
        </div>

        {liveStatus?.failure_message && (
          <div className='flex shrink-0 items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive'>
            <AlertTriangle className='mt-0.5 h-4 w-4 shrink-0' />
            <span className='break-all'>{liveStatus.failure_message}</span>
          </div>
        )}

        <Tabs value={tab} onValueChange={(v) => setTab(v as 'log' | 'output')} className='flex flex-1 flex-col overflow-hidden min-h-0'>
          <TabsList className='grid w-full grid-cols-2 shrink-0'>
            <TabsTrigger value='log'>Log</TabsTrigger>
            <TabsTrigger value='output'>Output</TabsTrigger>
          </TabsList>

          <TabsContent value='log' className='flex flex-1 flex-col overflow-hidden min-h-0 mt-3 data-[state=inactive]:hidden'>
            {statusInfo && (
              <div className='mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs'>
                <div className='flex items-center gap-2'>
                  <span className='text-muted-foreground'>Trạng thái:</span>
                  <Badge variant={statusInfo.variant} className={statusInfo.className}>
                    {statusInfo.label}
                  </Badge>
                  {statusInfo.description && (
                    <span className='text-muted-foreground'>
                      — {statusInfo.description}
                    </span>
                  )}
                </div>
                {isRunning && (
                  <span className='inline-flex items-center gap-1.5 text-emerald-600 font-medium text-xs'>
                    <Loader2 className='h-3 w-3 animate-spin' />
                    Live polling 5s
                  </span>
                )}
              </div>
            )}

            {logsQuery.isLoading ? (
              <div className='space-y-2 py-4'>
                <Skeleton className='h-4 w-3/4' />
                <Skeleton className='h-4 w-2/3' />
                <Skeleton className='h-4 w-1/2' />
              </div>
            ) : logsQuery.error ? (
              <div className='flex flex-col items-center justify-center py-12 gap-3 text-center'>
                <AlertTriangle className='h-8 w-8 text-amber-500' />
                <p className='text-sm text-destructive max-w-lg'>
                  {String(logsQuery.error)}
                </p>
                <Button
                  variant='outline'
                  size='sm'
                  className='gap-1.5'
                  onClick={() => void logsQuery.refetch()}
                >
                  <RefreshCw className='h-3.5 w-3.5' />
                  Thử lại
                </Button>
              </div>
            ) : logEntries.length > 0 ? (
              <>
                <div className='mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2'>
                  <div className='flex items-center gap-2 flex-wrap'>
                    <span className='text-xs text-muted-foreground'>
                      {isRunning ? '🟢 Trực tiếp (Live)' : 'Đã kết thúc'} —{' '}
                      {logEntries.length.toLocaleString()} dòng
                    </span>
                    <Button
                      variant='outline'
                      size='sm'
                      className='h-7 text-xs px-2'
                      onClick={() =>
                        setLogSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'))
                      }
                      title='Thay đổi thứ tự hiển thị log'
                    >
                      {logSortOrder === 'asc'
                        ? 'Thứ tự thời gian (Trên → Dưới)'
                        : 'Mới nhất ở trên (Dưới → Trên)'}
                    </Button>
                    <Button
                      variant={autoScroll ? 'default' : 'outline'}
                      size='sm'
                      className='h-7 text-xs px-2'
                      onClick={() => setAutoScroll(!autoScroll)}
                      title='Tự động cuộn xuống cuối khi có log mới'
                    >
                      Cuộn tự động: {autoScroll ? 'Bật' : 'Tắt'}
                    </Button>
                  </div>
                  <div className='flex items-center gap-1.5'>
                    <Button
                      variant='outline'
                      size='sm'
                      className='h-7 text-xs gap-1.5 font-medium'
                      onClick={handleDownloadLog}
                      disabled={downloadFullLogMutation.isPending}
                      title='Tải full log từ server Kaggle về máy'
                    >
                      {downloadFullLogMutation.isPending ? (
                        <Loader2 className='h-3.5 w-3.5 animate-spin' />
                      ) : (
                        <Download className='h-3.5 w-3.5 text-primary' />
                      )}
                      <span>Tải full log (.txt)</span>
                    </Button>
                    <Button
                      variant='ghost'
                      size='icon'
                      className='h-7 w-7'
                      title='Copy log'
                      onClick={handleCopyLog}
                    >
                      <Copy className='h-3.5 w-3.5' />
                    </Button>
                    <Button
                      variant='ghost'
                      size='icon'
                      className='h-7 w-7'
                      title='Reload'
                      onClick={() => void logsQuery.refetch()}
                    >
                      <RefreshCw className='h-3.5 w-3.5' />
                    </Button>
                  </div>
                </div>
                <pre
                  ref={logContainerRef}
                  className='flex-1 min-h-0 overflow-auto rounded-md border bg-zinc-950 dark:bg-black p-3.5 font-mono text-xs text-zinc-100 break-words whitespace-pre-wrap select-text leading-relaxed shadow-inner'
                >
                  {logTextSorted}
                </pre>
              </>
            ) : (
              <div className='py-8 text-center space-y-3 max-w-md mx-auto'>
                {isRunning ? (
                  <>
                    <Loader2 className='h-6 w-6 animate-spin mx-auto text-emerald-600' />
                    <p className='text-sm font-medium'>
                      Đang kết nối luồng live log từ Kaggle...
                    </p>
                    <p className='text-xs text-muted-foreground max-w-md mx-auto'>
                      Kernel đang chạy trên GPU. Nhật ký huấn luyện đang được đồng bộ trực tiếp theo thời gian thực (tự động làm mới mỗi 5 giây).
                    </p>
                  </>
                ) : (
                  <>
                    <div className='mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-amber-500/10 text-amber-500'>
                      <AlertTriangle className='h-5 w-5' />
                    </div>
                    <div>
                      <h4 className='text-sm font-semibold'>
                        {activeVersionObj?.status?.includes('cancel')
                          ? `Phiên bản ${activeVersionObj.version_number} đã bị hủy (Cancelled)`
                          : `Không có log cho Phiên bản ${activeVersionObj?.version_number ?? 1}`}
                      </h4>
                      <p className='mt-1 text-xs text-muted-foreground'>
                        {activeVersionObj?.status?.includes('cancel')
                          ? 'Phiên bản này đã bị dừng/hủy trước khi sinh log.'
                          : 'Phiên bản này chưa có dữ liệu log trên hệ thống Kaggle (hoặc chưa từng chạy).'}
                      </p>
                    </div>
                    {versions.length > 1 && (
                      <div className='pt-2 border-t border-border/50'>
                        <p className='text-xs text-muted-foreground mb-2'>
                          Chọn phiên bản trước đó để xem log và file output:
                        </p>
                        <div className='flex flex-wrap justify-center gap-2'>
                          {versions
                            .filter(
                              (v) =>
                                v.version_number !== activeVersionObj?.version_number
                            )
                            .slice(0, 3)
                            .map((v) => (
                              <Button
                                key={v.version_number}
                                variant='secondary'
                                size='sm'
                                className='h-7 text-xs gap-1.5'
                                onClick={() => {
                                  setSelectedVersion(v.version_number)
                                  setCurrentPath('')
                                }}
                              >
                                <span>Xem {v.title}</span>
                                <Badge
                                  variant='outline'
                                  className='text-[9px] px-1 py-0 h-3.5'
                                >
                                  {v.status}
                                </Badge>
                              </Button>
                            ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </TabsContent>

          <TabsContent value='output' className='flex flex-1 flex-col overflow-hidden min-h-0 mt-3 space-y-3 data-[state=inactive]:hidden'>
            {/* Top Toolbar: Destination Path & Global Actions */}
            <div className='flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 p-2.5'>
              <div className='flex items-center gap-2 min-w-0 flex-1'>
                <Button
                  variant='outline'
                  size='sm'
                  onClick={() => void pickFolder()}
                  className='shrink-0 h-8 gap-1.5'
                >
                  <FolderOpen className='h-3.5 w-3.5 text-muted-foreground' />
                  <span>Lưu vào thư mục</span>
                </Button>
                <span
                  className='min-w-0 truncate text-xs text-muted-foreground'
                  title={outDir ?? undefined}
                >
                  {outDir ? `→ ${outDir}` : 'Chưa chọn thư mục tải về máy'}
                </span>
              </div>
              <div className='flex items-center gap-1.5 shrink-0'>
                {currentPath && (
                  <Button
                    variant='outline'
                    size='sm'
                    className='h-8'
                    onClick={() => void handleDownload(currentPath)}
                    disabled={downloadMutation.isPending}
                    title={`Tải toàn bộ thư mục /${currentPath}`}
                  >
                    <Download className='mr-1.5 h-3.5 w-3.5' />
                    Tải thư mục này
                  </Button>
                )}
                <Button
                  variant='outline'
                  size='sm'
                  className='h-8 gap-1.5'
                  onClick={handleDownloadLog}
                  disabled={downloadFullLogMutation.isPending}
                  title='Tải full log từ server Kaggle về máy'
                >
                  {downloadFullLogMutation.isPending ? (
                    <Loader2 className='h-3.5 w-3.5 animate-spin' />
                  ) : (
                    <Download className='h-3.5 w-3.5 text-primary' />
                  )}
                  <span>Tải full log (.txt)</span>
                </Button>
                <Button
                  size='sm'
                  className='h-8'
                  onClick={() => void handleDownload(undefined)}
                  disabled={downloadMutation.isPending}
                >
                  {downloadMutation.isPending ? (
                    <Loader2 className='mr-1.5 h-3.5 w-3.5 animate-spin' />
                  ) : (
                    <Download className='mr-1.5 h-3.5 w-3.5' />
                  )}
                  Tải toàn bộ output
                </Button>
              </div>
            </div>

            {/* Folder Navigation Bar (like Modal VolumeBrowser) */}
            <div className='flex shrink-0 items-center justify-between gap-2 border-b pb-2 pt-1'>
              <div className='flex items-center gap-1.5 min-w-0 flex-1'>
                <Button
                  variant='outline'
                  size='icon'
                  className='h-8 w-8 shrink-0'
                  onClick={handleNavigateBack}
                  disabled={!currentPath}
                  title='Quay lại thư mục cha'
                >
                  <ArrowLeft className='h-4 w-4' />
                </Button>

                {/* Breadcrumbs */}
                <div className='flex items-center gap-1 overflow-x-auto text-sm font-medium'>
                  <Button
                    variant='ghost'
                    size='sm'
                    className={`h-7 px-2 text-xs ${!currentPath ? 'font-bold text-foreground' : 'text-muted-foreground'}`}
                    onClick={() => setCurrentPath('')}
                  >
                    <Home className='mr-1 h-3.5 w-3.5' />
                    root
                  </Button>
                  {breadcrumbs.map((bc, idx) => (
                    <div key={bc.path} className='flex items-center gap-1'>
                      <span className='text-muted-foreground text-xs'>/</span>
                      <Button
                        variant='ghost'
                        size='sm'
                        className={`h-7 px-2 text-xs ${idx === breadcrumbs.length - 1 ? 'font-bold text-foreground' : 'text-muted-foreground'}`}
                        onClick={() => setCurrentPath(bc.path)}
                      >
                        {bc.name}
                      </Button>
                    </div>
                  ))}
                </div>
              </div>

              <Button
                variant='ghost'
                size='icon'
                className='h-8 w-8 shrink-0'
                onClick={() => void filesQuery.refetch()}
                disabled={filesQuery.isRefetching}
                title='Làm mới danh sách file'
              >
                <RefreshCw
                  className={`h-4 w-4 ${filesQuery.isRefetching ? 'animate-spin' : ''}`}
                />
              </Button>
            </div>

            {/* File Table Content */}
            {filesQuery.isLoading ? (
              <div className='space-y-2 py-4'>
                <Skeleton className='h-8 w-full' />
                <Skeleton className='h-8 w-full' />
                <Skeleton className='h-8 w-full' />
              </div>
            ) : filesQuery.error ? (
              <p className='py-4 text-sm text-destructive'>
                Failed to list output: {String(filesQuery.error)}
              </p>
            ) : (filesQuery.data?.length ?? 0) === 0 ? (
              <div className='py-12 text-center space-y-3 max-w-md mx-auto'>
                <Folder className='h-8 w-8 mx-auto text-muted-foreground opacity-50' />
                <div>
                  <h4 className='text-sm font-semibold'>
                    Chưa có tệp đầu ra cho {activeVersionObj?.title ?? 'phiên bản này'}
                  </h4>
                  <p className='mt-1 text-xs text-muted-foreground'>
                    {activeVersionObj?.status?.includes('cancel')
                      ? 'Phiên bản này đã bị dừng/hủy trước khi tạo file đầu ra.'
                      : 'Không tìm thấy file output nào trong phiên bản này.'}
                  </p>
                </div>
                {versions.length > 1 && (
                  <div className='pt-2 border-t border-border/50'>
                    <p className='text-xs text-muted-foreground mb-2'>
                      Xem output của phiên bản trước đó:
                    </p>
                    <div className='flex flex-wrap justify-center gap-2'>
                      {versions
                        .filter(
                          (v) =>
                            v.version_number !== activeVersionObj?.version_number
                        )
                        .slice(0, 3)
                        .map((v) => (
                          <Button
                            key={v.version_number}
                            variant='outline'
                            size='sm'
                            className='h-7 text-xs'
                            onClick={() => {
                              setSelectedVersion(v.version_number)
                              setCurrentPath('')
                            }}
                          >
                            Xem output {v.title}
                          </Button>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className='flex-1 min-h-0 overflow-auto rounded-md border'>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className='w-12'>Loại</TableHead>
                      <TableHead>Tên</TableHead>
                      <TableHead className='w-36'>Kích thước</TableHead>
                      <TableHead className='w-28 text-right'>Thao tác</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {currentItems.length === 0 ? (
                      <TableRow>
                        <TableCell
                          colSpan={4}
                          className='py-8 text-center text-muted-foreground'
                        >
                          Thư mục này trống
                        </TableCell>
                      </TableRow>
                    ) : (
                      currentItems.map((item) => (
                        <TableRow
                          key={item.fullPath}
                          className={
                            item.type === 'directory'
                              ? 'cursor-pointer hover:bg-muted/60'
                              : ''
                          }
                          onClick={() => {
                            if (item.type === 'directory') {
                              setCurrentPath(item.fullPath)
                            }
                          }}
                        >
                          <TableCell>
                            {item.type === 'directory' ? (
                              <Folder className='h-4 w-4 text-yellow-500 fill-yellow-500/20' />
                            ) : (
                              <File className='h-4 w-4 text-muted-foreground' />
                            )}
                          </TableCell>
                          <TableCell className='font-medium font-mono text-xs'>
                            <span title={item.fullPath}>{item.name}</span>
                          </TableCell>
                          <TableCell className='text-xs text-muted-foreground'>
                            {item.size}
                          </TableCell>
                          <TableCell className='text-right'>
                            <div className='flex items-center justify-end gap-1'>
                              {item.type === 'directory' && (
                                <Button
                                  variant='ghost'
                                  size='icon'
                                  className='h-7 w-7'
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setCurrentPath(item.fullPath)
                                  }}
                                  title='Vào thư mục'
                                >
                                  <ChevronRight className='h-4 w-4' />
                                </Button>
                              )}
                              <Button
                                variant='ghost'
                                size='icon'
                                className='h-7 w-7'
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleCopyPath(item.fullPath)
                                }}
                                title='Copy đường dẫn'
                              >
                                <Copy className='h-3.5 w-3.5' />
                              </Button>
                              <Button
                                variant='ghost'
                                size='icon'
                                className='h-7 w-7 text-primary hover:text-primary'
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void handleDownload(item.fullPath)
                                }}
                                title={
                                  item.type === 'directory'
                                    ? 'Tải thư mục này'
                                    : 'Tải file này'
                                }
                              >
                                <Download className='h-3.5 w-3.5' />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
