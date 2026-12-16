import { useEffect, useState } from 'react'
import CloseIcon from '@mui/icons-material/Close'
import DownloadIcon from '@mui/icons-material/Download'
import ImageIcon from '@mui/icons-material/Image'
import LinkIcon from '@mui/icons-material/Link'
import SendIcon from '@mui/icons-material/Send'
import { Box, Button, CircularProgress, IconButton, Tooltip, Typography } from '@mui/material'
import { formatBytes } from '../api/errors'
import AttachmentSizeBadge from './AttachmentSizeBadge'
import { attachmentActionSx } from './AttachmentCard'
import PhotoSizeSelector from './PhotoSizeSelector'
import type { PhotoSize } from '../api/types'

export interface LightboxImage {
  id?: number
  url: string
  thumbnailUrl?: string | null
  previewUrl?: string | null
  previewStatus?: string
  filename: string
  size?: number | null
  photoSize?: PhotoSize | null
}

interface ImageLightboxProps {
  image: LightboxImage
  onClose: () => void
}

interface ImageAttachmentPreviewProps {
  image: LightboxImage
  onOpen: () => void
  lightControls?: boolean
  fullWidth?: boolean
  onPhotoSizeChange?: (size: PhotoSize) => Promise<void>
  onSend?: () => void
}

function isHeicImage(filename: string): boolean {
  return /\.(heic|heif)$/i.test(filename)
}

function useRenderableImageUrl(url: string | null, isHeic = false) {
  const [previewUrl, setPreviewUrl] = useState(isHeic ? '' : url)
  const [loading, setLoading] = useState(isHeic)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!isHeic) {
      setPreviewUrl(url)
      setLoading(false)
      setFailed(false)
      return
    }

    let active = true
    let objectUrl: string | null = null
    setPreviewUrl('')
    setLoading(true)
    setFailed(false)

    void (async () => {
      try {
        if (!url) throw new Error('Нет ссылки на оригинал')
        const response = await fetch(url)
        if (!response.ok) throw new Error(`Не удалось загрузить HEIC: ${response.status}`)

        const { heicTo } = await import('heic-to')
        const previewBlob = await heicTo({
          blob: await response.blob(),
          type: 'image/jpeg',
          quality: 0.9,
        })
        objectUrl = URL.createObjectURL(previewBlob)

        if (active) setPreviewUrl(objectUrl)
        else URL.revokeObjectURL(objectUrl)
      } catch {
        if (active) setFailed(true)
      } finally {
        if (active) setLoading(false)
      }
    })()

    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url, isHeic])

  return { previewUrl, loading, failed, onError: () => setFailed(true) }
}

async function downloadImage(image: LightboxImage) {
  const response = await fetch(image.url)
  if (!response.ok) {
    throw new Error(`Не удалось скачать изображение: ${response.status}`)
  }

  const objectUrl = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = objectUrl
  link.download = image.filename || 'image'
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(objectUrl)
}

async function copyImageLink(url: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(url)
      return
    } catch {
      // В небезопасном контексте или без разрешения используем старый способ.
    }
  }

  const textarea = document.createElement('textarea')
  textarea.value = url
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = document.execCommand('copy')
  textarea.remove()
  if (!copied) throw new Error('Не удалось скопировать ссылку')
}

export function ImageAttachmentPreview({
  image,
  onOpen,
  lightControls = false,
  fullWidth = false,
  onPhotoSizeChange,
  onSend,
}: ImageAttachmentPreviewProps) {
  const [downloading, setDownloading] = useState(false)
  const [copied, setCopied] = useState(false)
  const { previewUrl, failed, onError } = useRenderableImageUrl(image.thumbnailUrl ?? null)

  const handleDownload = async () => {
    if (downloading) return
    setDownloading(true)
    try {
      await downloadImage(image)
    } finally {
      setDownloading(false)
    }
  }

  const handleCopyLink = async () => {
    try {
      await copyImageLink(image.url)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }

  return (
    <Box sx={{ width: fullWidth ? '100%' : 120 }}>
      <Box sx={{ position: 'relative' }}>
        {!previewUrl || failed ? (
          <Box
            role="button"
            tabIndex={0}
            aria-label={`Открыть ${image.filename}`}
            onClick={onOpen}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onOpen()
              }
            }}
            sx={{
              width: fullWidth ? '100%' : 120,
              height: fullWidth ? 180 : 120,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 1,
              borderRadius: fullWidth ? 0 : '4px 4px 0 0',
              border: fullWidth ? 0 : '1px solid rgba(0,0,0,0.12)',
              borderBottom: 0,
              bgcolor: 'action.hover',
              cursor: 'pointer',
              p: 1,
              boxSizing: 'border-box',
            }}
          >
            <ImageIcon color="action" fontSize="large" />
            <Typography variant="caption" textAlign="center">
              {image.previewStatus === 'pending' ? 'Превью готовится…' : 'Превью недоступно'}
            </Typography>
          </Box>
        ) : (
          <Box
            component="img"
            src={previewUrl}
            alt={image.filename}
            loading="lazy"
            decoding="async"
            onError={onError}
            onClick={onOpen}
            sx={{
              display: 'block',
              width: fullWidth ? '100%' : 120,
              height: fullWidth ? 180 : 120,
              objectFit: fullWidth ? 'contain' : 'cover',
              bgcolor: fullWidth ? 'action.hover' : undefined,
              borderRadius: fullWidth ? 0 : '4px 4px 0 0',
              cursor: 'pointer',
              border: fullWidth ? 0 : '1px solid rgba(0,0,0,0.12)',
              borderBottom: 0,
            }}
          />
        )}
        <AttachmentSizeBadge bytes={image.size} photoSize={image.photoSize} />
      </Box>
      <Button
        fullWidth
        size="small"
        variant={fullWidth ? 'text' : 'outlined'}
        startIcon={
          downloading ? <CircularProgress size={14} color="inherit" /> : <DownloadIcon />
        }
        disabled={downloading}
        onClick={() => void handleDownload()}
        sx={fullWidth ? attachmentActionSx : {
          minWidth: 0,
          height: 28,
          borderRadius: 0,
          fontSize: 11,
          lineHeight: 1,
          textTransform: 'none',
          ...(lightControls
            ? {
                color: '#fff',
                borderColor: 'rgba(255,255,255,0.72)',
                '&:hover': {
                  borderColor: '#fff',
                  bgcolor: 'rgba(255,255,255,0.12)',
                },
                '&.Mui-disabled': {
                  color: 'rgba(255,255,255,0.65)',
                  borderColor: 'rgba(255,255,255,0.4)',
                },
              }
            : {}),
        }}
      >
        Скачать
      </Button>
      <Button
        fullWidth
        size="small"
        variant={fullWidth ? 'text' : 'outlined'}
        startIcon={<LinkIcon />}
        onClick={() => void handleCopyLink()}
        sx={fullWidth ? attachmentActionSx : {
          minWidth: 0,
          height: 28,
          borderTop: 0,
          borderRadius: onPhotoSizeChange || onSend ? 0 : '0 0 4px 4px',
          fontSize: 11,
          lineHeight: 1,
          textTransform: 'none',
          ...(lightControls
            ? {
                color: '#fff',
                borderColor: 'rgba(255,255,255,0.72)',
                '&:hover': {
                  borderColor: '#fff',
                  bgcolor: 'rgba(255,255,255,0.12)',
                },
              }
            : {}),
        }}
      >
        {copied ? 'Скопировано' : 'Копировать'}
      </Button>
      {onSend && (
        <Button
          fullWidth size="small" variant="outlined" startIcon={<SendIcon />} onClick={onSend}
          sx={{
            height: 32, borderTop: 0, borderRadius: onPhotoSizeChange ? 0 : '0 0 4px 4px',
            fontSize: 11, textTransform: 'none',
            ...(lightControls && {
              color: '#fff', borderColor: 'rgba(255,255,255,0.72)',
              '&:hover': { borderColor: '#fff', bgcolor: 'rgba(255,255,255,0.12)' },
            }),
          }}
        >
          Отправить
        </Button>
      )}
      {onPhotoSizeChange && <PhotoSizeSelector value={image.photoSize} onChange={onPhotoSizeChange} lightControls={lightControls} fullWidth={fullWidth} />}
    </Box>
  )
}

export default function ImageLightbox({ image, onClose }: ImageLightboxProps) {
  const [downloading, setDownloading] = useState(false)
  const [showOriginal, setShowOriginal] = useState(false)
  const { previewUrl, loading, failed, onError } = useRenderableImageUrl(
    showOriginal ? image.url : image.previewUrl ?? null,
    showOriginal && isHeicImage(image.filename),
  )

  useEffect(() => setShowOriginal(false), [image.url])

  const handleDownload = async () => {
    if (downloading) return
    setDownloading(true)

    try {
      await downloadImage(image)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <Box
      onClick={onClose}
      sx={{
        position: 'fixed',
        inset: 0,
        bgcolor: 'rgba(0,0,0,0.85)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1400,
        p: 2,
      }}
    >
      {(image.size != null || image.photoSize) && (
        <Typography
          variant="caption"
          sx={{
            position: 'absolute',
            top: 24,
            left: 16,
            px: 1,
            py: 0.4,
            borderRadius: 1,
            bgcolor: 'rgba(0,0,0,0.5)',
            color: '#fff',
            fontWeight: 600,
            pointerEvents: 'none',
          }}
        >
          {image.photoSize && <Box component="span" sx={{ display: 'block' }}>{image.photoSize.replace('x', ' х ')}</Box>}
          {image.size != null && <Box component="span" sx={{ display: 'block' }}>{formatBytes(image.size)}</Box>}
        </Typography>
      )}

      <Box
        sx={{
          position: 'absolute',
          top: 16,
          right: 16,
          display: 'flex',
          gap: 0.5,
        }}
      >
        <Button
          size="small"
          onClick={(event) => {
            event.stopPropagation()
            setShowOriginal((value) => !value)
          }}
          sx={{ color: '#fff', textTransform: 'none' }}
        >
          {showOriginal ? 'Показать превью' : 'Открыть оригинал'}
        </Button>
        <Tooltip title="Скачать">
          <span>
            <IconButton
              aria-label="Скачать изображение"
              disabled={downloading}
              onClick={(event) => {
                event.stopPropagation()
                void handleDownload()
              }}
              sx={{ color: '#fff' }}
            >
              {downloading ? <CircularProgress size={24} color="inherit" /> : <DownloadIcon />}
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title="Закрыть">
          <IconButton
            aria-label="Закрыть"
            onClick={(event) => {
              event.stopPropagation()
              onClose()
            }}
            sx={{ color: '#fff' }}
          >
            <CloseIcon />
          </IconButton>
        </Tooltip>
      </Box>

      {loading ? (
        <CircularProgress color="inherit" />
      ) : failed || !previewUrl ? (
        <Typography color="white">
          {showOriginal ? 'Не удалось отобразить оригинал. Его можно скачать.'
            : image.previewStatus === 'pending' ? 'Превью готовится. Оригинал доступен для просмотра и скачивания.'
              : 'Превью недоступно. Оригинал можно открыть или скачать.'}
        </Typography>
      ) : (
        <Box
          component="img"
          src={previewUrl}
          onError={onError}
          alt={image.filename}
          onClick={(event) => event.stopPropagation()}
          sx={{
            maxWidth: '95%',
            maxHeight: '95%',
            objectFit: 'contain',
            borderRadius: 1,
          }}
        />
      )}
    </Box>
  )
}
