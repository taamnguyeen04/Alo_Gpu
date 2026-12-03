import { useState } from 'react'
import {
  HardDrive,
  Upload,
  FolderOpen,
  Plus,
  RefreshCw,
  Copy,
  Check,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  useCurrentProfile,
  useVolumes,
  useVolumeCreate,
} from '@/hooks/use-modal'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { VolumeBrowser } from './components/volume-browser'
import { VolumeUploader } from './components/volume-uploader'

export function VolumesPage() {
  const { data: currentProfile } = useCurrentProfile()
  const {
    data: volumes,
    isLoading,
    refetch,
    isRefetching,
  } = useVolumes(currentProfile || undefined)
  const createVolume = useVolumeCreate()

  const [selectedVolume, setSelectedVolume] = useState<string | null>(null)
  const [newVolumeName, setNewVolumeName] = useState('')
  const [newVolumeVersion, setNewVolumeVersion] = useState<number>(2)
  const [isCreateOpen, setIsCreateOpen] = useState(false)
  const [copiedSnippet, setCopiedSnippet] = useState(false)

  const selectedVolumeObj = volumes?.find((v) => v.name === selectedVolume)

  const handleCreateVolume = async () => {
    if (!newVolumeName.trim()) {
      toast.error('Volume name is required')
      return
    }

    try {
      await createVolume.mutateAsync({
        name: newVolumeName.trim(),
        version: newVolumeVersion,
      })
      toast.success(
        `Volume "${newVolumeName.trim()}" (v${newVolumeVersion}) created successfully`
      )
      setNewVolumeName('')
      setNewVolumeVersion(2)
      setIsCreateOpen(false)
      refetch()
    } catch (error) {
      toast.error(`Failed to create volume: ${error}`)
    }
  }

  const handleCopySnippet = () => {
    if (!selectedVolume) return
    const isV2 = selectedVolumeObj?.version === 2
    const snippet = isV2
      ? `modal.Volume.from_name("${selectedVolume}", version=2)`
      : `modal.Volume.from_name("${selectedVolume}")`

    navigator.clipboard.writeText(snippet)
    setCopiedSnippet(true)
    toast.success('Copied Python snippet to clipboard')
    setTimeout(() => setCopiedSnippet(false), 2000)
  }

  return (
    <>
      <Header fixed>
        <div className='flex items-center gap-2'>
          <span className='text-sm text-muted-foreground'>
            Profile: <Badge variant='outline'>{currentProfile || 'None'}</Badge>
          </span>
        </div>
        <Button
          variant='outline'
          size='sm'
          onClick={() => refetch()}
          disabled={isRefetching}
          className='ml-auto'
        >
          <RefreshCw
            className={`mr-2 h-4 w-4 ${isRefetching ? 'animate-spin' : ''}`}
          />
          Refresh
        </Button>
      </Header>

      <Main>
        <div className='mb-6 flex items-center justify-between'>
          <div>
            <h1 className='text-2xl font-bold tracking-tight'>Volumes</h1>
            <p className='text-muted-foreground'>
              Manage your Modal volumes (v1 & v2) and persistent storage
            </p>
          </div>
          <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
            <DialogTrigger asChild>
              <Button size='sm'>
                <Plus className='mr-2 h-4 w-4' />
                Create Volume
              </Button>
            </DialogTrigger>
            <DialogContent className='sm:max-w-[460px]'>
              <DialogHeader>
                <DialogTitle>Create New Volume</DialogTitle>
                <DialogDescription>
                  Create persistent storage on Modal. Choose between Volumes v2
                  or legacy v1.
                </DialogDescription>
              </DialogHeader>
              <div className='space-y-4 pt-2'>
                <div>
                  <label className='text-sm font-medium'>Volume Name</label>
                  <Input
                    placeholder='e.g., model-weights'
                    value={newVolumeName}
                    onChange={(e) => setNewVolumeName(e.target.value)}
                    className='mt-1'
                  />
                </div>

                <div>
                  <label className='text-sm font-medium'>Volume Version</label>
                  <div className='mt-2 grid grid-cols-2 gap-2.5'>
                    <div
                      onClick={() => setNewVolumeVersion(2)}
                      className={`cursor-pointer rounded-lg border p-3 transition-all ${
                        newVolumeVersion === 2
                          ? 'border-primary bg-primary/5 ring-1 ring-primary'
                          : 'border-border hover:bg-muted/50'
                      }`}
                    >
                      <div className='mb-1 flex items-center justify-between'>
                        <span className='flex items-center gap-1 text-sm font-semibold'>
                          <Zap className='h-3.5 w-3.5 text-amber-500' />
                          Volume v2
                        </span>
                        <Badge
                          variant='default'
                          className='border-emerald-500/20 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400'
                        >
                          Recommended
                        </Badge>
                      </div>
                      <p className='text-xs text-muted-foreground'>
                        No file count limit, high-concurrency writes, fast
                        commit & sync.
                      </p>
                    </div>

                    <div
                      onClick={() => setNewVolumeVersion(1)}
                      className={`cursor-pointer rounded-lg border p-3 transition-all ${
                        newVolumeVersion === 1
                          ? 'border-primary bg-primary/5 ring-1 ring-primary'
                          : 'border-border hover:bg-muted/50'
                      }`}
                    >
                      <div className='mb-1 flex items-center justify-between'>
                        <span className='text-sm font-semibold'>Volume v1</span>
                        <Badge
                          variant='outline'
                          className='px-1.5 py-0 text-[10px] text-muted-foreground'
                        >
                          Legacy
                        </Badge>
                      </div>
                      <p className='text-xs text-muted-foreground'>
                        Classic volume architecture. Recommended for &lt;50k
                        files.
                      </p>
                    </div>
                  </div>
                </div>

                <div className='flex justify-end gap-2 pt-2'>
                  <Button
                    variant='outline'
                    onClick={() => setIsCreateOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={handleCreateVolume}
                    disabled={createVolume.isPending}
                  >
                    {createVolume.isPending ? 'Creating...' : 'Create Volume'}
                  </Button>
                </div>
              </div>
            </DialogContent>
          </Dialog>
        </div>

        {/* Volume Grid */}
        {isLoading && (
          <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            {[...Array(4)].map((_, i) => (
              <Card key={i}>
                <CardContent className='p-6'>
                  <div className='h-6 w-24 animate-pulse rounded bg-muted' />
                  <div className='mt-2 h-4 w-32 animate-pulse rounded bg-muted' />
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {!isLoading && volumes && volumes.length > 0 && (
          <div className='mb-6'>
            <h2 className='mb-3 text-sm font-medium text-muted-foreground'>
              Select a volume ({volumes.length})
            </h2>
            <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4'>
              {volumes.map((volume) => (
                <Card
                  key={volume.name}
                  className={`cursor-pointer transition-all hover:shadow-md ${
                    selectedVolume === volume.name ? 'ring-2 ring-primary' : ''
                  }`}
                  onClick={() => setSelectedVolume(volume.name)}
                >
                  <CardContent className='p-6'>
                    <div className='mb-2 flex items-center justify-between gap-2'>
                      <div className='flex min-w-0 items-center gap-2'>
                        <HardDrive className='h-5 w-5 shrink-0' />
                        <span className='truncate font-medium'>
                          {volume.name}
                        </span>
                      </div>
                      {volume.version === 2 ? (
                        <Badge
                          variant='default'
                          className='shrink-0 border-emerald-500/20 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400'
                        >
                          v2
                        </Badge>
                      ) : volume.version === 1 ? (
                        <Badge
                          variant='outline'
                          className='shrink-0 px-1.5 py-0 text-[10px] text-muted-foreground'
                        >
                          v1
                        </Badge>
                      ) : null}
                    </div>
                    <p className='text-xs text-muted-foreground'>
                      {volume.created_at || 'Created recently'}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* Empty State */}
        {!isLoading && volumes?.length === 0 && (
          <Card>
            <CardContent className='flex flex-col items-center justify-center py-12'>
              <HardDrive className='mb-4 h-12 w-12 text-muted-foreground' />
              <h3 className='mb-2 text-lg font-semibold'>No volumes found</h3>
              <p className='mb-4 text-center text-muted-foreground'>
                Create your first volume to start storing files.
              </p>
              <Button onClick={() => setIsCreateOpen(true)}>
                <Plus className='mr-2 h-4 w-4' />
                Create Volume
              </Button>
            </CardContent>
          </Card>
        )}

        {/* Selected Volume Tabs & Details */}
        {selectedVolume && (
          <div className='mt-6 space-y-4'>
            <div className='flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3 shadow-xs'>
              <div className='flex items-center gap-2.5'>
                <HardDrive className='h-5 w-5 text-muted-foreground' />
                <span className='font-semibold'>{selectedVolume}</span>
                {selectedVolumeObj?.version === 2 ? (
                  <Badge
                    variant='default'
                    className='border-emerald-500/20 bg-emerald-500/10 text-xs text-emerald-600 dark:text-emerald-400'
                  >
                    Volume v2 (High Performance)
                  </Badge>
                ) : (
                  <Badge
                    variant='outline'
                    className='text-xs text-muted-foreground'
                  >
                    Volume v1 (Legacy)
                  </Badge>
                )}
              </div>

              <Button
                variant='outline'
                size='sm'
                onClick={handleCopySnippet}
                className='h-8 text-xs'
              >
                {copiedSnippet ? (
                  <Check className='mr-1.5 h-3.5 w-3.5 text-emerald-500' />
                ) : (
                  <Copy className='mr-1.5 h-3.5 w-3.5' />
                )}
                {copiedSnippet ? 'Copied' : 'Copy Python Snippet'}
              </Button>
            </div>

            <Tabs defaultValue='browser'>
              <TabsList>
                <TabsTrigger value='browser'>
                  <FolderOpen className='mr-2 h-4 w-4' />
                  Browser
                </TabsTrigger>
                <TabsTrigger value='upload'>
                  <Upload className='mr-2 h-4 w-4' />
                  Upload
                </TabsTrigger>
              </TabsList>

              <TabsContent value='browser' className='mt-4'>
                <VolumeBrowser
                  key={selectedVolume}
                  volumeName={selectedVolume}
                />
              </TabsContent>

              <TabsContent value='upload' className='mt-4'>
                <VolumeUploader volumeName={selectedVolume} />
              </TabsContent>
            </Tabs>
          </div>
        )}
      </Main>
    </>
  )
}
