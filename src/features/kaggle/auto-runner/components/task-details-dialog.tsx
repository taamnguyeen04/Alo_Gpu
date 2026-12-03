import { Copy, Terminal } from 'lucide-react'
import { toast } from 'sonner'
import type { AutoRunnerTask } from '@/lib/kaggle-types'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'

interface TaskDetailsDialogProps {
  task: AutoRunnerTask | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function TaskDetailsDialog({
  task,
  open,
  onOpenChange,
}: TaskDetailsDialogProps) {
  if (!task) return null

  const handleCopy = (text: string, label: string) => {
    navigator.clipboard.writeText(text)
    toast.success(`Đã sao chép ${label} vào clipboard`)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-2xl max-h-[85vh] flex flex-col overflow-hidden'>
        <DialogHeader>
          <div className='flex items-center gap-2'>
            <Terminal className='h-5 w-5 text-primary' />
            <DialogTitle className='text-base'>Chi tiết tác vụ hàng đợi</DialogTitle>
          </div>
          <DialogDescription className='text-xs'>
            Mã tác vụ: {task.id}
          </DialogDescription>
        </DialogHeader>

        <div className='flex-1 overflow-y-auto space-y-4 py-2 text-xs'>
          {/* Metadata Grid */}
          <div className='grid grid-cols-2 sm:grid-cols-3 gap-2.5 rounded-lg border bg-muted/30 p-3'>
            <div>
              <span className='text-muted-foreground block text-[11px]'>Trạng thái:</span>
              <Badge variant={task.status === 'completed' ? 'default' : task.status === 'failed' ? 'destructive' : 'secondary'} className='mt-1 text-[11px] capitalize'>
                {task.status}
              </Badge>
            </div>
            <div>
              <span className='text-muted-foreground block text-[11px]'>Tài khoản:</span>
              <span className='font-medium'>{task.accountId || 'Chưa gán'}</span>
            </div>
            <div>
              <span className='text-muted-foreground block text-[11px]'>Kernel ID:</span>
              <span className='font-medium break-all'>{task.kernelRef || 'Chưa có'}</span>
            </div>
            <div>
              <span className='text-muted-foreground block text-[11px]'>Thời điểm tạo:</span>
              <span>{task.createdAt ? new Date(task.createdAt).toLocaleString('vi-VN') : '—'}</span>
            </div>
            <div>
              <span className='text-muted-foreground block text-[11px]'>Bắt đầu chạy:</span>
              <span>{task.startedAt ? new Date(task.startedAt).toLocaleString('vi-VN') : '—'}</span>
            </div>
            <div>
              <span className='text-muted-foreground block text-[11px]'>Hoàn thành:</span>
              <span>{task.completedAt ? new Date(task.completedAt).toLocaleString('vi-VN') : '—'}</span>
            </div>
          </div>

          {/* Full Command */}
          <div>
            <div className='flex items-center justify-between mb-1.5'>
              <span className='font-semibold text-muted-foreground'>Lệnh thực thi (Command):</span>
              <Button
                variant='ghost'
                size='sm'
                className='h-6 px-2 text-xs gap-1'
                onClick={() => handleCopy(task.command, 'lệnh')}
              >
                <Copy className='h-3 w-3' />
                Sao chép
              </Button>
            </div>
            <pre className='rounded-md border bg-zinc-950 p-2.5 text-zinc-100 font-mono text-xs whitespace-pre-wrap break-all select-text'>
              {task.command}
            </pre>
          </div>

          {/* Error Message (if any) */}
          {task.error && (
            <div>
              <span className='font-semibold text-destructive mb-1.5 block'>Thông báo lỗi:</span>
              <pre className='rounded-md border border-destructive/30 bg-destructive/10 p-2.5 text-destructive font-mono text-xs whitespace-pre-wrap break-all select-text'>
                {task.error}
              </pre>
            </div>
          )}

          {/* Output Log Path */}
          {task.logPath && (
            <div>
              <div className='flex items-center justify-between mb-1.5'>
                <span className='font-semibold text-muted-foreground'>Đường dẫn file Log đã lưu:</span>
                <Button
                  variant='ghost'
                  size='sm'
                  className='h-6 px-2 text-xs gap-1'
                  onClick={() => handleCopy(task.logPath!, 'đường dẫn log')}
                >
                  <Copy className='h-3 w-3' />
                  Sao chép đường dẫn
                </Button>
              </div>
              <div className='rounded-md border bg-muted/40 p-2.5 text-xs font-mono break-all select-text'>
                {task.logPath}
                {task.logBytes ? (
                  <span className='ml-2 text-muted-foreground'>
                    ({(task.logBytes / 1024).toFixed(1)} KB, {task.logLines ?? 0} dòng)
                  </span>
                ) : null}
              </div>
            </div>
          )}

          {/* Push Output (stdout/stderr) */}
          {task.output && (
            <div>
              <span className='font-semibold text-muted-foreground mb-1.5 block'>Nhật ký tiến trình Push (CLI Output):</span>
              <pre className='rounded-md border bg-zinc-950 p-2.5 text-zinc-300 font-mono text-[11px] max-h-48 overflow-y-auto whitespace-pre-wrap break-all select-text'>
                {task.output}
              </pre>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
