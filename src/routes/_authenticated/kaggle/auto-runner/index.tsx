import { createFileRoute } from '@tanstack/react-router'
import { KaggleAutoRunnerPage } from '@/features/kaggle/auto-runner'

export const Route = createFileRoute('/_authenticated/kaggle/auto-runner/')({
  component: KaggleAutoRunnerPage,
})
