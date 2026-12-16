import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
} from 'react'
import {
  Alert,
  Avatar,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Drawer,
  IconButton,
  Link,
  MenuItem,
  Paper,
  Snackbar,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material'
import ArrowBackIcon from '@mui/icons-material/ArrowBack'
import SendIcon from '@mui/icons-material/Send'
import ImageIcon from '@mui/icons-material/Image'
import CloseIcon from '@mui/icons-material/Close'
import ReplyIcon from '@mui/icons-material/Reply'
import CheckCircleIcon from '@mui/icons-material/CheckCircle'
import EditNoteIcon from '@mui/icons-material/EditNote'
import EditIcon from '@mui/icons-material/Edit'
import OpenInNewIcon from '@mui/icons-material/OpenInNew'
import PersonIcon from '@mui/icons-material/Person'
import ReceiptLongIcon from '@mui/icons-material/ReceiptLong'
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined'
import Inventory2OutlinedIcon from '@mui/icons-material/Inventory2Outlined'
import LocalOfferOutlinedIcon from '@mui/icons-material/LocalOfferOutlined'
import HistoryIcon from '@mui/icons-material/History'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline'
import RefreshIcon from '@mui/icons-material/Refresh'
import ScheduleIcon from '@mui/icons-material/Schedule'
import PushPinIcon from '@mui/icons-material/PushPin'
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined'
import { AxiosError } from 'axios'
import { useNavigate, useParams } from 'react-router-dom'
import client from '../api/client'
import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_MB,
  describeApiError,
  formatBytes,
  logApiError,
} from '../api/errors'
import AttachmentSizeBadge from '../components/AttachmentSizeBadge'
import SketchSendDialog from '../components/SketchSendDialog'
import ProductionDownloadButton from '../components/ProductionDownloadButton'
import DngAttachmentPreview, {
  isDngAttachment,
  isDngFile,
} from '../components/DngAttachmentPreview'
import ImageLightbox, {
  ImageAttachmentPreview,
  type LightboxImage,
} from '../components/ImageLightbox'
import PdfAttachmentPreview, {
  isPdfAttachment,
  isPdfFile,
} from '../components/PdfAttachmentPreview'
import type {
  Attachment,
  PhotoSize,
  BluesalesStatusOption,
  BluesalesTag,
  Message,
  MessagesPage,
  OrderArticle,
  OrderAssignee,
  Order,
  OrderEvent,
  OrderMetrics,
  UpdateOrderPayload,
  UploadResponse,
} from '../api/types'

const MESSAGES_PAGE_SIZE = 30
const PRODUCTION_TEXT_SIZE_KEY = 'metalica.productionTextSize'
const PRODUCTION_TEXT_SIZES = [
  { value: '30x40', label: '30 × 40' },
  { value: '40x60', label: '40 × 60' },
  { value: '60x80', label: '60 × 80' },
] as const
type ProductionTextSize = (typeof PRODUCTION_TEXT_SIZES)[number]['value']

function readProductionTextSize(): ProductionTextSize {
  try {
    const stored = window.localStorage.getItem(PRODUCTION_TEXT_SIZE_KEY)
    if (stored === '40x60' || stored === 'small') return '40x60'
    if (stored === '60x80') return '60x80'
    return '30x40'
  } catch {
    return '30x40'
  }
}
import { useAuth } from '../auth/AuthContext'
import { BRAND, ACCENT } from '../theme'
import {
  formatDateTime,
  formatDuration,
  roleLabel,
} from '../utils'

const HEIC_EXTENSION_PATTERN = /\.(heic|heif)$/i
const DISTRIBUTION_TAG_NAMES = new Set(['диджитал', 'фотопечать', 'ретушь', 'нейро'])

function getOrderTagColors(tagName: string): { bgcolor: string; color: string } {
  const normalizedTagName = tagName.trim().toLocaleLowerCase('ru-RU')
  if (normalizedTagName === 'испания') return { bgcolor: '#ffeb3b', color: 'text.primary' }
  if (normalizedTagName === 'срочно') return { bgcolor: 'error.main', color: '#fff' }
  if (DISTRIBUTION_TAG_NAMES.has(normalizedTagName)) return { bgcolor: 'success.main', color: '#fff' }
  return { bgcolor: 'primary.main', color: '#fff' }
}

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || HEIC_EXTENSION_PATTERN.test(file.name)
}

function isSupportedAttachment(file: File): boolean {
  return isImageFile(file) || isPdfFile(file) || isDngFile(file)
}

function isHeicFile(file: File): boolean {
  return HEIC_EXTENSION_PATTERN.test(file.name)
}

interface PendingAttachment {
  id: string
  file: File
  previewUrl: string | null
}

interface AssigneesResponse {
  managers: OrderAssignee[]
  sketchDesigners: OrderAssignee[]
  revisionDesigners: OrderAssignee[]
}

const EMPTY_ASSIGNEES: AssigneesResponse = {
  managers: [],
  sketchDesigners: [],
  revisionDesigners: [],
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few
  return many
}

// Render a resolution duration (in seconds) as "n часов m минут" with
// correct Russian pluralization. Falls back to minutes/seconds when short.
function formatRevisionResolution(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const parts: string[] = []
  if (h > 0) parts.push(`${h} ${plural(h, 'час', 'часа', 'часов')}`)
  if (m > 0) parts.push(`${m} ${plural(m, 'минуту', 'минуты', 'минут')}`)
  if (parts.length === 0) {
    const s = total % 60
    return `${s} ${plural(s, 'секунду', 'секунды', 'секунд')}`
  }
  return parts.join(' ')
}

function initials(name: string): string {
  return name
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('')
}

function canEditOrderResponsibles(role: string | undefined, scopes: string[] | undefined): boolean {
  if ((role ?? '').toUpperCase() === 'ADMIN') return true
  const normalizedScopes = (scopes ?? []).map((scope) => scope.toUpperCase())
  return (
    normalizedScopes.includes('ORDERS_CHANGE_RESPONSIBLE') ||
    normalizedScopes.includes('ORDERS.CHANGE_RESPONSIBLE')
  )
}

// Decide which side a message sits on. We anchor the current user to the right,
// otherwise designers go left / managers go right as a visual convention.
function isOwnSide(authorId: number, currentUserId: number | undefined): boolean {
  return authorId === currentUserId
}

function formatPinDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
  })
}

function MessageBubble({
  message,
  ownSide,
  onOpenImage,
  resolvedSeconds,
  isPinned,
  updatingPinnedSketch,
  onTogglePinnedSketch,
  onPhotoSizeChange,
  onSendPhoto,
}: {
  message: Message
  ownSide: boolean
  onOpenImage: (image: LightboxImage) => void
  resolvedSeconds?: number | null
  isPinned: boolean
  updatingPinnedSketch: boolean
  onTogglePinnedSketch: () => void
  onSendPhoto?: (photo: Attachment) => void
  onPhotoSizeChange: (messageId: number, attachmentId: number, size: PhotoSize) => Promise<void>
}) {
  const isRequest = message.kind === 'REVISION_REQUEST'
  const isAnswer = message.kind === 'REVISION_ANSWER'
  const isResolved = isRequest && resolvedSeconds != null

  // Semantic styling: blue messages, orange revision requests, green answers.
  // Revision messages keep their accent regardless of side so the thread is
  // easy to scan; normal messages follow the chat convention (own = blue).
  let bubbleBg: string = ownSide
    ? `linear-gradient(135deg, ${BRAND.deep}, ${BRAND.main})`
    : '#ffffff'
  let bubbleColor: string = ownSide ? '#ffffff' : 'text.primary'
  let accentBorder = ownSide ? 'none' : `1px solid ${BRAND.pale}`
  let leftBar: string | undefined

  if (isRequest) {
    bubbleBg = ACCENT.revisionSoft
    bubbleColor = '#5a3000'
    accentBorder = `1px solid ${ACCENT.revision}33`
    leftBar = ACCENT.revision
  } else if (isAnswer) {
    bubbleBg = ACCENT.resolutionSoft
    bubbleColor = '#11401a'
    accentBorder = `1px solid ${ACCENT.resolution}33`
    leftBar = ACCENT.resolution
  }

  return (
    <Box
      id={`order-message-${message.id}`}
      tabIndex={-1}
      sx={{
        display: 'flex',
        justifyContent: ownSide ? 'flex-end' : 'flex-start',
        mb: 1.5,
        scrollMarginBlock: 24,
        borderRadius: 1.5,
        '&:focus': { outline: `2px solid ${BRAND.main}`, outlineOffset: 4 },
      }}
    >
      <Stack
        direction={ownSide ? 'row-reverse' : 'row'}
        spacing={1}
        sx={{ maxWidth: '80%' }}
      >
        <Avatar
          sx={{
            width: 34,
            height: 34,
            fontSize: 13,
            color: '#fff',
            background: ownSide
              ? `linear-gradient(135deg, ${BRAND.deep}, ${BRAND.main})`
              : `linear-gradient(135deg, ${BRAND.main}, ${BRAND.light})`,
          }}
        >
          {initials(message.author.name)}
        </Avatar>
        <Box>
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            justifyContent={ownSide ? 'flex-end' : 'flex-start'}
            sx={{ mb: 0.3 }}
          >
            <Typography variant="caption" sx={{ fontWeight: 600 }}>
              {message.author.name}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {roleLabel(message.author.role)}
            </Typography>
          </Stack>

          <Paper
            elevation={0}
            sx={{
              p: 1.5,
              background: bubbleBg,
              color: bubbleColor,
              border: accentBorder,
              borderLeft: leftBar ? `4px solid ${leftBar}` : accentBorder,
              borderRadius: 1.5,
              boxShadow: `0 4px 14px ${BRAND.deep}1f`,
            }}
          >
            {isPinned && (
              <Chip
                size="small"
                icon={<PushPinIcon />}
                label="Закреплено"
                sx={{ mb: 1, bgcolor: '#fff', color: BRAND.deep, fontWeight: 700 }}
              />
            )}
            {(isRequest || isAnswer) && (
              <Box sx={{ mb: 0.8 }}>
                <Chip
                  size="small"
                  icon={
                    isRequest ? (
                      <EditNoteIcon sx={{ color: '#fff !important', fontSize: 16 }} />
                    ) : (
                      <CheckCircleIcon
                        sx={{ color: '#fff !important', fontSize: 16 }}
                      />
                    )
                  }
                  label={isRequest ? 'Запрос правки' : 'Правка готова'}
                  sx={{
                    bgcolor: isRequest ? ACCENT.revision : ACCENT.resolution,
                    color: '#fff',
                    fontWeight: 700,
                  }}
                />
              </Box>
            )}

            {isAnswer && message.answerTo && (
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 0.5,
                  mb: 0.8,
                  px: 1,
                  py: 0.5,
                  borderRadius: 1,
                  bgcolor: `${ACCENT.resolution}14`,
                }}
              >
                <ReplyIcon sx={{ fontSize: 16 }} />
                <Typography variant="caption" sx={{ fontStyle: 'italic' }}>
                  ответ на правку:{' '}
                  {message.answerTo.body
                    ? message.answerTo.body.slice(0, 60)
                    : '(без текста)'}
                </Typography>
              </Box>
            )}

            {message.body && (
              <Typography
                variant="body2"
                sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
              >
                {message.body}
              </Typography>
            )}

            {message.attachments.length > 0 && (
              <Box
                sx={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 1,
                  mt: message.body ? 1 : 0,
                }}
              >
                {message.attachments.map((att) =>
                  isPdfAttachment(att) ? (
                    <PdfAttachmentPreview
                      key={att.id}
                      url={att.url}
                      bytes={att.size}
                    />
                  ) : isDngAttachment(att) ? (
                    <DngAttachmentPreview
                      key={att.id}
                      url={att.url}
                      filename={att.filename}
                      bytes={att.size}
                    />
                  ) : (
                    <Box key={att.id} sx={{ maxWidth: '100%', minWidth: 0 }}>
                      <ImageAttachmentPreview
                        image={att}
                        onSend={onSendPhoto && (() => onSendPhoto(att))}
                        onPhotoSizeChange={(size) => onPhotoSizeChange(message.id, att.id, size)}
                        lightControls={ownSide && !isRequest && !isAnswer}
                        onOpen={() =>
                          onOpenImage(att)
                        }
                      />
                    </Box>
                  ),
                )}
              </Box>
            )}

            <Typography
              variant="caption"
              sx={{
                display: 'block',
                textAlign: 'right',
                mt: 0.5,
                opacity: 0.7,
              }}
            >
              {formatDateTime(message.createdAt)}
            </Typography>

            {isResolved && (
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 0.5,
                  mt: 0.8,
                  pt: 0.6,
                  borderTop: `1px solid ${ACCENT.resolution}33`,
                }}
              >
                <CheckCircleIcon sx={{ fontSize: 14, color: ACCENT.resolution }} />
                <Typography
                  variant="caption"
                  sx={{ fontWeight: 700, color: ACCENT.resolution }}
                >
                  Решена за {formatRevisionResolution(resolvedSeconds!)}
                </Typography>
              </Box>
            )}
            <Button
              size="small"
              startIcon={isPinned ? <PushPinIcon /> : <PushPinOutlinedIcon />}
              disabled={updatingPinnedSketch}
              onClick={onTogglePinnedSketch}
              sx={{ mt: 0.5, color: 'inherit', fontSize: 11 }}
            >
              {isPinned ? 'Открепить' : 'Закрепить эскиз'}
            </Button>
          </Paper>
        </Box>
      </Stack>
    </Box>
  )
}

// Человекочитаемые подписи полей заказа для системных событий лога.
const EVENT_FIELD_LABELS: Record<string, string> = {
  finalSketchMessage: 'итоговый эскиз',
  pinnedSketch: 'закреплённый эскиз',
  printPhoto: 'фото для печати',
  attachmentCleanupRearmed: 'новый срок удаления вложений',
  sketchDesigner: 'художника эскиза',
  revisionDesigner: 'художника правок',
  orderStatus: 'статус заказа',
  crmStatus: 'CRM-статус',
  orderNumber: 'номер заказа',
  title: 'название',
  note: 'примечание',
  comment: 'комментарий',
  dialogLink: 'ссылку на диалог',
  sketchStartedAt: 'дату начала эскиза',
  sketchReadyAt: 'дату готовности эскиза',
}

// Системная запись лога заказа: по центру ленты, «кто что с чего на что поменял».
function SystemEventRow({ event }: { event: OrderEvent }) {
  const isPayment = event.field === 'paymentSucceeded'
  const label = EVENT_FIELD_LABELS[event.field] ?? event.field
  const fromBluesales = !event.actor && event.source === 'bluesales'
  const actorName = event.actor?.name ?? (fromBluesales ? 'BlueSales' : 'Система')
  const dash = '—'
  const isSketchDate = event.field === 'sketchStartedAt' || event.field === 'sketchReadyAt'
  const from = event.oldValue?.trim()
    ? isSketchDate
      ? formatDateTime(event.oldValue)
      : event.oldValue
    : dash
  const to = event.newValue?.trim()
    ? isSketchDate
      ? formatDateTime(event.newValue)
      : event.newValue
    : dash
  return (
    <Box sx={{ display: 'flex', justifyContent: 'center', my: 1 }}>
      <Paper
        elevation={0}
        sx={{
          px: 1.5,
          py: 0.75,
          borderRadius: 2,
          bgcolor: `${BRAND.pale}66`,
          border: `1px solid ${BRAND.pale}`,
          maxWidth: '92%',
        }}
      >
        <Stack
          direction="row"
          spacing={0.75}
          alignItems="center"
          justifyContent="center"
          sx={{ flexWrap: 'wrap' }}
        >
          {isPayment
            ? <CheckCircleIcon sx={{ fontSize: 15, color: 'success.main' }} />
            : <HistoryIcon sx={{ fontSize: 15, color: 'text.secondary' }} />}
          <Typography variant="caption" sx={{ color: 'text.secondary', textAlign: 'center' }}>
            {isPayment ? <><b>{to}</b> · ЮKassa</> : (
              <>
                <b>{actorName}</b> {fromBluesales ? 'изменил' : 'изменил(а)'} {label}:{' '}
                <Box component="span" sx={{ textDecoration: 'line-through', opacity: 0.7 }}>
                  {from}
                </Box>{' '}
                → <b>{to}</b>
              </>
            )}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ opacity: 0.6 }}>
            {formatDateTime(event.createdAt)}
          </Typography>
        </Stack>
      </Paper>
    </Box>
  )
}

function InfoRow({
  label,
  value,
}: {
  label: ReactNode
  value: ReactNode
}) {
  return (
    <Stack
      direction="row"
      spacing={1}
      justifyContent="space-between"
      alignItems="baseline"
      sx={{ py: 0.4 }}
    >
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ flexShrink: 0, fontSize: '0.84rem' }}
      >
        {label}
      </Typography>
      <Typography
        variant="body2"
        sx={{ fontWeight: 600, textAlign: 'right', wordBreak: 'break-word' }}
      >
        {value}
      </Typography>
    </Stack>
  )
}

function SectionTitle({
  icon,
  children,
}: {
  icon: ReactNode
  children: ReactNode
}) {
  return (
    <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 0.5 }}>
      <Box sx={{ display: 'flex', color: BRAND.main }}>{icon}</Box>
      <Typography variant="subtitle2" sx={{ fontWeight: 800 }}>
        {children}
      </Typography>
    </Stack>
  )
}

function OrderInfoPanel({
  order,
  orderStatusOptions,
  sketchDesignerAssignees,
  revisionDesignerAssignees,
  canReassignResponsible,
  updatingOrderStatus,
  updatingResponsible,
  updatingDialogLink,
  onOrderStatusChange,
  onResponsibleChange,
  onDialogLinkChange,
  savingPrintPhoto,
  printPhotoError,
  textSize,
  onTextSizeChange,
  onAddPrintPhotos,
  onRemovePrintPhoto,
  onOpenImage,
  inDrawer = false,
}: {
  order: Order
  orderStatusOptions: BluesalesStatusOption[]
  sketchDesignerAssignees: OrderAssignee[]
  revisionDesignerAssignees: OrderAssignee[]
  canReassignResponsible: boolean
  updatingOrderStatus: boolean
  updatingResponsible: boolean
  updatingDialogLink: boolean
  onOrderStatusChange: (statusId: number) => void
  onResponsibleChange: (
    field: 'sketchDesignerId' | 'revisionDesignerId',
    userId: number | '',
  ) => void
  onDialogLinkChange: (dialogLink: string) => void
  savingPrintPhoto: boolean
  printPhotoError: string | null
  textSize: ProductionTextSize
  onTextSizeChange: (size: ProductionTextSize) => void
  onAddPrintPhotos: (files: File[], inscriptions?: boolean) => void
  onRemovePrintPhoto: (photoId: number) => void
  onOpenImage: (image: LightboxImage) => void
  inDrawer?: boolean
}) {
  const bs = order.bluesalesInfo
  const lead = order.lead
  const dash = '—'
  const [editingDialogLink, setEditingDialogLink] = useState(false)
  const [dialogLinkDraft, setDialogLinkDraft] = useState(order.dialogLink ?? '')
  const bluesalesCustomerUrl =
    lead?.bsCustomerId != null
      ? `https://bluesales.ru/app/Customers/CustomerView.aspx?id=${lead.bsCustomerId}`
      : null

  useEffect(() => {
    if (!editingDialogLink) {
      setDialogLinkDraft(order.dialogLink ?? '')
    }
  }, [order.dialogLink, editingDialogLink])

  return (
    <Paper
      variant={inDrawer ? 'elevation' : 'outlined'}
      elevation={0}
      sx={
        inDrawer
          ? {
              width: '100%',
              flexShrink: 0,
              p: 2,
              borderRadius: 0,
              overflowY: 'visible',
            }
          : {
              width: 320,
              flexShrink: 0,
              p: 2,
              borderRadius: 1.5,
              overflowY: 'auto',
              display: { xs: 'none', lg: 'block' },
            }
      }
    >
      <SectionTitle icon={<ReceiptLongIcon fontSize="small" />}>
        Информация о заказе
      </SectionTitle>
      {order.metavista && (
        <Box sx={{ mb: 2 }}>
          <InfoRow label="Номер Metavista" value={order.metavista.externalId} />
          <InfoRow label="Оплата Metavista" value={order.metavista.paymentStatus ?? dash} />
          <InfoRow label="Сумма Metavista" value={order.metavista.totalEur == null ? dash : `${order.metavista.totalEur.toLocaleString('ru-RU')} €`} />
          {order.metavista.exchangeRate != null && <InfoRow label="Курс при отправке" value={`${order.metavista.exchangeRate} ₽/€${order.metavista.rateSource === 'fallback' ? ' (резервный)' : ''}`} />}
          <InfoRow label="Отправка в БС" value={({ WAITING_PAYMENT: 'Ожидает оплаты', PENDING: 'В очереди', RETRY: 'Повтор отправки', REVIEW: 'Требуется проверка в БС', EXPORTED: 'Отправлен', DELETED: 'Удалён в Metavista', SKIPPED: 'Нет соответствующих товаров' } as Record<string, string>)[order.metavista.exportState] ?? order.metavista.exportState} />
          {order.metavista.lastError && <Alert severity="warning" sx={{ my: 1 }}>{order.metavista.lastError}</Alert>}
          {order.metavista.snapshot && <>
            <InfoRow label="Клиент Metavista" value={`${order.metavista.snapshot.customer.firstName} ${order.metavista.snapshot.customer.lastName}`} />
            <InfoRow label="Email" value={order.metavista.snapshot.customer.email} />
            <InfoRow label="Телефон" value={order.metavista.snapshot.customer.phone ?? dash} />
            <InfoRow label="Адрес Metavista" value={Object.values(order.metavista.snapshot.delivery).join(', ')} />
            {order.metavista.snapshot.items.map(item => <InfoRow key={item.id} label={item.name} value={`${item.spec ?? ''} × ${item.qty}`} />)}
          </>}
          {order.metavista.files.filter(file => order.metavista?.snapshot?.items.some(item => item.id === file.itemId && item.files.some(f => f.id === file.fileId && f.slot === file.slot))).map(file => (
            <Box key={file.id} sx={{ py: 0.5 }}><a href={file.url} target="_blank" rel="noreferrer">{file.slot === 'original' ? 'Оригинал' : file.slot === 'back' ? 'Надпись на обороте' : 'Файл печати'} · {file.itemId}</a></Box>
          ))}
          <Typography variant="caption" color="text.secondary"><a href="https://www.cbr-xml-daily.ru/" target="_blank" rel="noreferrer">Курсы валют, API</a></Typography>
        </Box>
      )}
      <Stack divider={<Divider flexItem />}>
        <InfoRow
          label="Менеджер ведения"
          value={order.deliveryManagerName?.trim() ? order.deliveryManagerName : dash}
        />
        <InfoRow
          label="Менеджер оформления"
          value={order.onboardingManagerName?.trim() ? order.onboardingManagerName : dash}
        />
        <Box sx={{ pt: 1.4, pb: 0.6 }}>
          <TextField
            select
            label="Художник эскиза"
            size="small"
            value={order.sketchDesigner?.id != null ? String(order.sketchDesigner.id) : ''}
            onChange={(e) =>
              onResponsibleChange(
                'sketchDesignerId',
                e.target.value ? Number(e.target.value) : '',
              )
            }
            fullWidth
            disabled={!canReassignResponsible || updatingResponsible}
            helperText={
              sketchDesignerAssignees.length === 0
                ? 'Нет пользователей с ролью художника эскиза'
                : !canReassignResponsible
                  ? 'Только просмотр: нужен скоуп на изменение ответственных'
                  : undefined
            }
          >
            <MenuItem value="">Не назначен</MenuItem>
            {order.sketchDesigner &&
              !sketchDesignerAssignees.some(
                (assignee) => assignee.id === order.sketchDesigner!.id,
              ) && (
                <MenuItem value={String(order.sketchDesigner.id)}>
                  {order.sketchDesigner.name}
                </MenuItem>
              )}
            {sketchDesignerAssignees.map((assignee) => (
              <MenuItem key={assignee.id} value={String(assignee.id)}>
                {assignee.name}
              </MenuItem>
            ))}
          </TextField>
        </Box>
        <Box sx={{ py: 0.6 }}>
          <TextField
            select
            label="Художник правок"
            size="small"
            value={order.revisionDesigner?.id != null ? String(order.revisionDesigner.id) : ''}
            onChange={(e) =>
              onResponsibleChange(
                'revisionDesignerId',
                e.target.value ? Number(e.target.value) : '',
              )
            }
            fullWidth
            disabled={!canReassignResponsible || updatingResponsible}
            helperText={
              revisionDesignerAssignees.length === 0
                ? 'Нет пользователей с ролью художника правок'
                : !canReassignResponsible
                  ? 'Только просмотр: нужен скоуп на изменение ответственных'
                  : undefined
            }
          >
            <MenuItem value="">Не назначен</MenuItem>
            {order.revisionDesigner &&
              !revisionDesignerAssignees.some(
                (assignee) => assignee.id === order.revisionDesigner!.id,
              ) && (
                <MenuItem value={String(order.revisionDesigner.id)}>
                  {order.revisionDesigner.name}
                </MenuItem>
              )}
            {revisionDesignerAssignees.map((assignee) => (
              <MenuItem key={assignee.id} value={String(assignee.id)}>
                {assignee.name}
              </MenuItem>
            ))}
          </TextField>
        </Box>
      </Stack>

      {bs && (
        <Box sx={{ mt: 2 }}>
          <SectionTitle icon={<ReceiptLongIcon fontSize="small" />}>
            Данные BlueSales
          </SectionTitle>
          <Stack divider={<Divider flexItem />}>
            <Box sx={{ py: 0.4 }}>
              <Stack direction="row" spacing={1} justifyContent="space-between" alignItems="center">
                <Typography variant="caption" color="text.secondary" sx={{ flexShrink: 0 }}>
                  Диалог BS
                </Typography>
                {editingDialogLink ? (
                  <Stack direction="row" spacing={0.25} alignItems="center">
                    <TextField
                      size="small"
                      value={dialogLinkDraft}
                      placeholder="Вставьте ссылку"
                      onChange={(e) => setDialogLinkDraft(e.target.value)}
                      disabled={updatingDialogLink}
                      sx={{ minWidth: 168 }}
                    />
                    <Button
                      size="small"
                      onClick={() => {
                        onDialogLinkChange(dialogLinkDraft)
                        setEditingDialogLink(false)
                      }}
                      disabled={updatingDialogLink}
                      sx={{ minWidth: 40, px: 1 }}
                    >
                      OK
                    </Button>
                    <Button
                      size="small"
                      color="inherit"
                      onClick={() => {
                        setDialogLinkDraft(order.dialogLink ?? '')
                        setEditingDialogLink(false)
                      }}
                      disabled={updatingDialogLink}
                      sx={{ minWidth: 56, px: 1 }}
                    >
                      Отмена
                    </Button>
                  </Stack>
                ) : (
                  <Stack
                    direction="row"
                    spacing={0.25}
                    alignItems="center"
                    justifyContent="flex-end"
                    sx={{ minWidth: 0, flex: 1 }}
                  >
                    {order.dialogLink ? (
                      <Link
                        href={order.dialogLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        underline="hover"
                        title={order.dialogLink}
                        sx={{
                          minWidth: 0,
                          maxWidth: '100%',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          display: 'block',
                          fontWeight: 700,
                        }}
                      >
                        {order.dialogLink}
                      </Link>
                    ) : (
                      <Typography
                        variant="body2"
                        component="span"
                        color="text.secondary"
                        sx={{
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontWeight: 600,
                        }}
                      >
                        Ссылка не добавлена
                      </Typography>
                    )}
                    <Tooltip title="Редактировать ссылку">
                      <IconButton
                        size="small"
                        onClick={() => setEditingDialogLink(true)}
                        sx={{
                          ml: 0.25,
                          p: 0.5,
                          color: 'text.secondary',
                          '&:hover': { color: 'text.primary' },
                        }}
                      >
                        <EditIcon sx={{ fontSize: 18 }} />
                      </IconButton>
                    </Tooltip>
                  </Stack>
                )}
              </Stack>
            </Box>
            <Box sx={{ py: 1.2 }}>
              <TextField
                select
                label="Статус заказа"
                size="small"
                value={order.orderStatusId != null ? String(order.orderStatusId) : ''}
                onChange={(e) => {
                  if (!e.target.value) return
                  onOrderStatusChange(Number(e.target.value))
                }}
                fullWidth
                disabled={
                  updatingOrderStatus ||
                  order.source !== 'BLUESALES' ||
                  orderStatusOptions.length === 0
                }
              >
                {order.source !== 'BLUESALES' && (
                  <MenuItem value="">Недоступно для ручного заказа</MenuItem>
                )}
                {order.source === 'BLUESALES' && <MenuItem value="">Не выбран</MenuItem>}
                {order.orderStatusId != null && orderStatusOptions.length === 0 && (
                  <MenuItem value={String(order.orderStatusId)}>
                    {order.orderStatus ?? `Статус #${order.orderStatusId}`}
                  </MenuItem>
                )}
                {orderStatusOptions.map((status) => (
                  <MenuItem key={status.id} value={String(status.id)}>
                    {status.name}
                  </MenuItem>
                ))}
              </TextField>
              {order.orderStatusSync && (
                <Alert
                  severity={
                    order.orderStatusSync.state === 'failed'
                      ? 'error'
                      : order.orderStatusSync.state === 'retrying'
                        ? 'warning'
                        : 'info'
                  }
                  sx={{ mt: 1 }}
                >
                  {order.orderStatusSync.state === 'failed'
                    ? 'Отправка прекращена: заказ удалён или недоступен в BlueSales.'
                    : order.orderStatusSync.state === 'retrying'
                    ? `BlueSales пока не принял статус. Автоматический повтор №${order.orderStatusSync.attempts}.`
                    : 'Статус сохранён. Отправляется в BlueSales.'}
                  {order.orderStatusSync.lastError
                    ? ` ${order.orderStatusSync.lastError}`
                    : ''}
                </Alert>
              )}
            </Box>
            <InfoRow
              label="Сумма"
              value={
                bs.totalSum != null
                  ? `${bs.totalSum.toLocaleString('ru-RU')} ₽`
                  : dash
              }
            />
            <InfoRow label="Служба доставки" value={bs.deliveryService ?? dash} />
            <InfoRow label="Способ доставки" value={bs.deliveryType ?? dash} />
            <InfoRow label="Срочность" value={bs.urgency ?? dash} />
            <InfoRow label="Дедлайн отправки" value={bs.shippingDeadline ?? dash} />
          </Stack>
        </Box>
      )}

      <Box sx={{ mt: 2 }}>
        <SectionTitle icon={<PersonIcon fontSize="small" />}>
          Клиент
        </SectionTitle>
        {lead ? (
          <Stack divider={<Divider flexItem />}>
            <InfoRow label="ФИО" value={lead.fullName ?? lead.name ?? dash} />
            {lead.name && lead.name !== lead.fullName && (
              <InfoRow label="Имя" value={lead.name} />
            )}
            <InfoRow
              label="ID клиента в BS"
              value={
                bluesalesCustomerUrl ? (
                  <Link
                    href={bluesalesCustomerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    sx={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 0.5,
                      fontWeight: 700,
                    }}
                  >
                    {lead.bsCustomerId}
                    <OpenInNewIcon sx={{ fontSize: 15 }} />
                  </Link>
                ) : (
                  dash
                )
              }
            />
            <InfoRow label="CRM-статус" value={lead.crmStatus ?? dash} />
            {lead.payments && (
              <InfoRow label="Оплаты" value={<Box component="span" sx={{ whiteSpace: 'pre-wrap' }}>{lead.payments}</Box>} />
            )}
          </Stack>
        ) : (
          <Typography variant="body2" color="text.secondary">
            Клиент не привязан
          </Typography>
        )}
      </Box>
      <PrintPhotosBar
        order={order}
        savingPrintPhoto={savingPrintPhoto}
        printPhotoError={printPhotoError}
        textSize={textSize}
        onTextSizeChange={onTextSizeChange}
        onAddPrintPhotos={onAddPrintPhotos}
        onRemovePrintPhoto={onRemovePrintPhoto}
        onOpenImage={onOpenImage}
      />
    </Paper>
  )
}

const printPhotoActionSx = {
  minWidth: 0,
  height: 28,
  borderTop: 0,
  borderRadius: 0,
  fontSize: 11,
  lineHeight: 1,
  textTransform: 'none',
} as const

function PrintPhotosBar(props: React.ComponentProps<typeof PrintFilesBar>) {
  return <>
    <PrintFilesBar {...props} />
    <PrintFilesBar {...props} inscriptions order={{ ...props.order, printPhotos: props.order.printInscriptions }} />
  </>
}

function PrintFilesBar({
  inscriptions = false,
  order,
  savingPrintPhoto,
  printPhotoError,
  textSize,
  onTextSizeChange,
  onAddPrintPhotos,
  onRemovePrintPhoto,
  onOpenImage,
}: {
  inscriptions?: boolean
  order: Order
  savingPrintPhoto: boolean
  printPhotoError: string | null
  textSize: ProductionTextSize
  onTextSizeChange: (size: ProductionTextSize) => void
  onAddPrintPhotos: (files: File[], inscriptions?: boolean) => void
  onRemovePrintPhoto: (photoId: number) => void
  onOpenImage: (image: LightboxImage) => void
}) {
  return (
    <Box
      component="section"
      aria-label={inscriptions ? 'Надписи для печати' : 'Фото для печати'}
      sx={{ mt: 2 }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        if (!savingPrintPhoto && e.dataTransfer.files.length) {
          onAddPrintPhotos(Array.from(e.dataTransfer.files), inscriptions)
        }
      }}
      onPaste={(e) => {
        if (!savingPrintPhoto && e.clipboardData.files.length) {
          e.preventDefault()
          onAddPrintPhotos(Array.from(e.clipboardData.files), inscriptions)
        }
      }}
    >
      <SectionTitle icon={<ImageIcon fontSize="small" />}>
        {inscriptions ? 'Надписи для печати' : 'Фото для печати'}
      </SectionTitle>
      <Stack spacing={1} sx={{ mb: 1 }}>
        <ToggleButtonGroup
          value={textSize}
          exclusive
          size="small"
          fullWidth
          aria-label="Размер текста на файле для производства"
          onChange={(_, value) => {
            if (value) onTextSizeChange(value)
          }}
        >
          {PRODUCTION_TEXT_SIZES.map((size) => (
            <ToggleButton key={size.value} value={size.value}>{size.label}</ToggleButton>
          ))}
        </ToggleButtonGroup>
        <Button
          component="label"
          size="small"
          variant="outlined"
          disabled={savingPrintPhoto}
          startIcon={savingPrintPhoto ? <CircularProgress size={16} /> : <ImageIcon />}
        >
          {savingPrintPhoto ? 'Сохранение…' : inscriptions ? 'Добавить надписи' : 'Добавить фото'}
          <input
            type="file"
            multiple
            accept="image/*,.heic,.heif,application/pdf,.pdf,image/dng,image/x-adobe-dng,.dng"
            hidden
            disabled={savingPrintPhoto}
            onChange={(e) => {
              if (e.target.files?.length) onAddPrintPhotos(Array.from(e.target.files), inscriptions)
              e.target.value = ''
            }}
          />
        </Button>
      </Stack>
      {printPhotoError && <Alert severity="error" sx={{ mb: 1 }}>{printPhotoError}</Alert>}
      {(order.printPhotos?.length ?? 0) > 0 ? (
        <Box
          sx={{
            display: 'flex',
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'flex-start',
            gap: 1,
            pb: 0.5,
          }}
        >
          {order.printPhotos!.map((photo) => (
            <Box key={photo.id} sx={{ flexShrink: 0, width: 120 }}>
              {isPdfAttachment(photo) ? (
                <PdfAttachmentPreview url={photo.url} bytes={photo.size} />
              ) : isDngAttachment(photo) ? (
                <DngAttachmentPreview url={photo.url} filename={photo.filename} bytes={photo.size} />
              ) : (
                <ImageAttachmentPreview
                  image={photo}
                  onOpen={() => onOpenImage(photo)}
                />
              )}
              {!isPdfAttachment(photo) && !isDngAttachment(photo) && (
                <ProductionDownloadButton
                  compact
                  orderId={order.id}
                  attachmentId={photo.id}
                  textSize={textSize}
                />
              )}
              <Button
                fullWidth
                size="small"
                color="error"
                variant="outlined"
                startIcon={<DeleteOutlineIcon />}
                sx={{ ...printPhotoActionSx, borderRadius: '0 0 4px 4px' }}
                disabled={savingPrintPhoto}
                onClick={() => onRemovePrintPhoto(photo.id)}
                aria-label={`Убрать ${photo.filename}`}
              >
                Убрать
              </Button>
            </Box>
          ))}
        </Box>
      ) : (
        <Typography variant="body2" color="text.secondary">Файлы не прикреплены</Typography>
      )}
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1, lineHeight: 1.5 }}>
        Изображения, PDF или DNG. Можно выбрать или перетащить несколько файлов.
      </Typography>
    </Box>
  )
}

function toMoscowDateTimeInput(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

function fromMoscowDateTimeInput(value: string): string | null {
  if (!value) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!match) return null
  const [, year, month, day, hour, minute] = match
  const utcMs =
    Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)) -
    3 * 60 * 60 * 1000
  return new Date(utcMs).toISOString()
}

function SketchDatesCard({
  sketchStartedAt,
  sketchReadyAt,
  saving,
  onSave,
}: {
  sketchStartedAt: string | null
  sketchReadyAt: string | null
  saving: boolean
  onSave: (startedAt: string | null, readyAt: string | null) => void
}) {
  const [startedDraft, setStartedDraft] = useState(() =>
    toMoscowDateTimeInput(sketchStartedAt),
  )
  const [readyDraft, setReadyDraft] = useState(() => toMoscowDateTimeInput(sketchReadyAt))

  useEffect(() => {
    if (saving) return
    setStartedDraft(toMoscowDateTimeInput(sketchStartedAt))
    setReadyDraft(toMoscowDateTimeInput(sketchReadyAt))
  }, [sketchStartedAt, sketchReadyAt, saving])

  const invalidRange = Boolean(startedDraft && readyDraft && readyDraft < startedDraft)
  const changed =
    startedDraft !== toMoscowDateTimeInput(sketchStartedAt) ||
    readyDraft !== toMoscowDateTimeInput(sketchReadyAt)

  return (
    <Paper
      variant="outlined"
      sx={{
        p: 1.5,
        borderRadius: 2,
        bgcolor: `${BRAND.pale}3d`,
        borderColor: `${BRAND.main}33`,
      }}
    >
      <SectionTitle icon={<ScheduleIcon fontSize="small" />}>Сроки эскиза</SectionTitle>
      <Stack spacing={1.25} sx={{ mt: 1.25 }}>
        <TextField
          type="datetime-local"
          label="Начало работы"
          value={startedDraft}
          onChange={(event) => setStartedDraft(event.target.value)}
          size="small"
          fullWidth
          disabled={saving}
          InputLabelProps={{ shrink: true }}
          inputProps={{ step: 60 }}
        />
        <TextField
          type="datetime-local"
          label="Эскиз готов"
          value={readyDraft}
          onChange={(event) => setReadyDraft(event.target.value)}
          size="small"
          fullWidth
          disabled={saving}
          error={invalidRange}
          helperText={invalidRange ? 'Готовность не может быть раньше начала' : 'Время по Москве'}
          InputLabelProps={{ shrink: true }}
          inputProps={{ step: 60 }}
        />
        <Button
          variant="contained"
          size="small"
          disabled={saving || !changed || invalidRange}
          onClick={() =>
            onSave(
              fromMoscowDateTimeInput(startedDraft),
              fromMoscowDateTimeInput(readyDraft),
            )
          }
        >
          {saving ? 'Сохранение…' : 'Сохранить даты'}
        </Button>
      </Stack>
    </Paper>
  )
}

/** Наше поле «Примечание» скрыто. Вернуть: поставить true. */
const SHOW_ORDER_NOTE = false

function OrderArticlesPanel({
  articles,
  tags,
  noteDraft,
  commentDraft,
  canEditComment,
  commentChanged,
  sketchStartedAt,
  sketchReadyAt,
  savingNote,
  savingComment,
  savingSketchDates,
  onNoteDraftChange,
  onSaveNote,
  onCommentDraftChange,
  onSaveComment,
  onSaveSketchDates,
  inDrawer = false,
}: {
  articles: OrderArticle[]
  tags: BluesalesTag[]
  noteDraft: string
  commentDraft: string
  canEditComment: boolean
  commentChanged: boolean
  sketchStartedAt: string | null
  sketchReadyAt: string | null
  savingNote: boolean
  savingComment: boolean
  savingSketchDates: boolean
  onNoteDraftChange: (value: string) => void
  onSaveNote: () => void
  onCommentDraftChange: (value: string) => void
  onSaveComment: () => void
  onSaveSketchDates: (startedAt: string | null, readyAt: string | null) => void
  inDrawer?: boolean
}) {
  return (
    <Paper
      variant={inDrawer ? 'elevation' : 'outlined'}
      elevation={0}
      sx={
        inDrawer
          ? {
              width: '100%',
              flexShrink: 0,
              p: 2,
              borderRadius: 0,
              overflowY: 'visible',
              display: 'flex',
              flexDirection: 'column',
            }
          : {
              width: 300,
              flexShrink: 0,
              p: 2,
              borderRadius: 1.5,
              overflowY: 'auto',
              display: { xs: 'none', lg: 'flex' },
              flexDirection: 'column',
            }
      }
    >
      <SectionTitle icon={<Inventory2OutlinedIcon fontSize="small" />}>
        Артикулы заказа
      </SectionTitle>
      {articles.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          Артикулы не найдены
        </Typography>
      ) : (
        <Stack divider={<Divider flexItem />} spacing={0}>
          {articles.map((item, index) => (
            <Stack
              key={`${item.article ?? 'noart'}-${index}`}
              direction="row"
              spacing={1}
              alignItems="flex-start"
              justifyContent="space-between"
              sx={{ py: 0.8 }}
            >
              <Box sx={{ minWidth: 0 }}>
                <Typography
                  variant="body2"
                  sx={{ fontWeight: 700, fontFamily: 'monospace', wordBreak: 'break-word' }}
                >
                  {item.article ?? '—'}
                </Typography>
                {item.name && (
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ display: 'block', wordBreak: 'break-word' }}
                  >
                    {item.name}
                  </Typography>
                )}
                {item.size && (
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ display: 'block', wordBreak: 'break-word' }}
                  >
                    Размер: {item.size}
                  </Typography>
                )}
                {item.comment && (
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ display: 'block', fontStyle: 'italic', wordBreak: 'break-word' }}
                  >
                    {item.comment}
                  </Typography>
                )}
              </Box>
              {item.quantity != null && (
                <Chip
                  size="small"
                  label={`×${item.quantity.toLocaleString('ru-RU')}`}
                  sx={{ flexShrink: 0, fontWeight: 700, bgcolor: `${BRAND.pale}99` }}
                />
              )}
            </Stack>
          ))}
        </Stack>
      )}
      <Divider sx={{ my: 2 }} />
      <SectionTitle icon={<LocalOfferOutlinedIcon fontSize="small" />}>
        Теги клиента
      </SectionTitle>
      {tags.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          Теги не найдены
        </Typography>
      ) : (
        <Stack direction="row" useFlexGap flexWrap="wrap" gap={0.75}>
          {tags.map((tag) => (
            <Chip
              key={tag.id}
              size="small"
              label={tag.name}
              title={`BlueSales tag ID: ${tag.id}`}
              sx={{
                ...getOrderTagColors(tag.name),
                fontWeight: 700,
              }}
            />
          ))}
        </Stack>
      )}
      {SHOW_ORDER_NOTE && (
        <>
          <Divider sx={{ my: 2 }} />
          <SectionTitle icon={<EditNoteIcon fontSize="small" />}>Примечание</SectionTitle>
          <TextField
            value={noteDraft}
            onChange={(event) => onNoteDraftChange(event.target.value)}
            placeholder="Добавьте примечание к заказу"
            multiline
            minRows={3}
            maxRows={8}
            fullWidth
            size="small"
            disabled={savingNote}
            inputProps={{ maxLength: 5000 }}
          />
          <Button
            variant="contained"
            size="small"
            fullWidth
            onClick={onSaveNote}
            disabled={savingNote}
            sx={{ mt: 1 }}
          >
            {savingNote ? 'Сохранение…' : 'Сохранить примечание'}
          </Button>
        </>
      )}
      {canEditComment && (
        <>
          <Divider sx={{ my: 2 }} />
          <SectionTitle icon={<EditNoteIcon fontSize="small" />}>Комментарий</SectionTitle>
          <TextField
            value={commentDraft}
            onChange={(event) => onCommentDraftChange(event.target.value)}
            placeholder="Комментарий менеджера в BlueSales"
            multiline
            minRows={3}
            maxRows={8}
            fullWidth
            size="small"
            disabled={savingComment}
            inputProps={{ maxLength: 5000 }}
          />
          <Button
            variant="contained"
            size="small"
            fullWidth
            onClick={onSaveComment}
            disabled={savingComment || !commentChanged}
            sx={{ mt: 1 }}
          >
            {savingComment ? 'Сохранение…' : 'Сохранить комментарий'}
          </Button>
        </>
      )}
      <Box sx={{ mt: 'auto', pt: 3 }}>
        <SketchDatesCard
          sketchStartedAt={sketchStartedAt}
          sketchReadyAt={sketchReadyAt}
          saving={savingSketchDates}
          onSave={onSaveSketchDates}
        />
      </Box>
    </Paper>
  )
}

export default function OrderThreadPage() {
  const { id } = useParams<{ id: string }>()
  const orderId = Number(id)
  const navigate = useNavigate()
  const { user } = useAuth()

  const [order, setOrder] = useState<Order | null>(null)
  const [orderStatuses, setOrderStatuses] = useState<BluesalesStatusOption[]>([])
  const [sketchDesignerAssignees, setSketchDesignerAssignees] = useState<OrderAssignee[]>([])
  const [revisionDesignerAssignees, setRevisionDesignerAssignees] = useState<OrderAssignee[]>([])
  const [metrics, setMetrics] = useState<OrderMetrics | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [events, setEvents] = useState<OrderEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [nextCursor, setNextCursor] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [body, setBody] = useState('')
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([])
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null)
  const [sendPhoto, setSendPhoto] = useState<Attachment | null>(null)
  const [photoResult, setPhotoResult] = useState<{ warning: string | null } | null>(null)
  useEffect(() => { setSendPhoto(null); setPhotoResult(null) }, [orderId])
  const [updatingPinnedSketch, setUpdatingPinnedSketch] = useState(false)
  const [jumpingToSketchId, setJumpingToSketchId] = useState<number | null>(null)
  const [sketchError, setSketchError] = useState<string | null>(null)
  const [scrollTarget, setScrollTarget] = useState<{ id: number } | null>(null)
  const [savingPrintPhoto, setSavingPrintPhoto] = useState(false)
  const [printPhotoError, setPrintPhotoError] = useState<string | null>(null)
  const [productionTextSize, setProductionTextSize] = useState<ProductionTextSize>(readProductionTextSize)
  const jumpControllerRef = useRef<AbortController | null>(null)
  const savingPrintPhotoRef = useRef(false)
  const [infoOpen, setInfoOpen] = useState(false)

  const [editOpen, setEditOpen] = useState(false)
  const [editNumber, setEditNumber] = useState('')
  const [editTitle, setEditTitle] = useState('')
  const [editDialogLink, setEditDialogLink] = useState('')
  const [editSketchDesignerId, setEditSketchDesignerId] = useState<number | ''>('')
  const [editRevisionDesignerId, setEditRevisionDesignerId] = useState<number | ''>('')
  const [savingEdit, setSavingEdit] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [updatingOrderStatus, setUpdatingOrderStatus] = useState(false)
  const [updatingResponsible, setUpdatingResponsible] = useState(false)
  const [updatingDialogLink, setUpdatingDialogLink] = useState(false)
  const [noteDraft, setNoteDraft] = useState('')
  const [savingNote, setSavingNote] = useState(false)
  const [commentDraft, setCommentDraft] = useState('')
  const [savingComment, setSavingComment] = useState(false)
  const commentDraftRef = useRef('')
  const lastSavedCommentRef = useRef('')
  const [savingSketchDates, setSavingSketchDates] = useState(false)
  const [refreshingFromBs, setRefreshingFromBs] = useState(false)
  const [refreshLocked, setRefreshLocked] = useState(false)
  const refreshLockTimerRef = useRef<number | undefined>(undefined)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const listEndRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const loadingOlderRef = useRef(false)
  const pendingScrollBottomRef = useRef(true)
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([])
  const canReassignResponsible = canEditOrderResponsibles(user?.role, user?.scopes)

  const loadAll = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [orderRes, metricsRes, messagesRes, eventsRes, statusesRes, assigneesRes] =
        await Promise.all([
          client.get<Order>(`/orders/${orderId}`),
          client.get<OrderMetrics>(`/orders/${orderId}/metrics`),
          client.get<MessagesPage<Message>>(`/orders/${orderId}/messages`, {
            params: { limit: MESSAGES_PAGE_SIZE },
          }),
          client.get<OrderEvent[]>(`/orders/${orderId}/events`),
          client.get<BluesalesStatusOption[]>('/orders/order-statuses'),
          canReassignResponsible
            ? client.get<AssigneesResponse>('/orders/assignees')
            : Promise.resolve({ data: EMPTY_ASSIGNEES }),
        ])
      setOrder(orderRes.data)
      setNoteDraft(orderRes.data.note ?? '')
      const incomingComment = orderRes.data.bluesalesInfo?.comment ?? ''
      commentDraftRef.current = incomingComment
      lastSavedCommentRef.current = incomingComment
      setCommentDraft(incomingComment)
      setMetrics(metricsRes.data)
      setMessages(messagesRes.data.items)
      setEvents(eventsRes.data)
      setNextCursor(messagesRes.data.nextCursor)
      setHasMore(messagesRes.data.hasMore)
      pendingScrollBottomRef.current = true
      setOrderStatuses(statusesRes.data)
      setSketchDesignerAssignees(assigneesRes.data.sketchDesigners)
      setRevisionDesignerAssignees(assigneesRes.data.revisionDesigners)
    } catch (err) {
      logApiError('загрузка заказа', err)
      setError(describeApiError(err, 'Не удалось загрузить заказ'))
    } finally {
      setLoading(false)
    }
  }, [canReassignResponsible, orderId])

  const refreshEvents = useCallback(async () => {
    try {
      const { data } = await client.get<OrderEvent[]>(`/orders/${orderId}/events`)
      setEvents(data)
    } catch (err) {
      // Лог событий не критичен для работы с заказом, но молчать о сбое нельзя.
      logApiError('загрузка событий заказа', err)
    }
  }, [orderId])

  const loadOlder = useCallback(async () => {
    if (loadingOlderRef.current || !hasMore || nextCursor == null) return
    loadingOlderRef.current = true
    setLoadingOlder(true)
    const container = scrollRef.current
    const prevHeight = container?.scrollHeight ?? 0
    const prevTop = container?.scrollTop ?? 0
    try {
      const { data } = await client.get<MessagesPage<Message>>(
        `/orders/${orderId}/messages`,
        { params: { limit: MESSAGES_PAGE_SIZE, before: nextCursor } },
      )
      setMessages((prev) => {
        const existing = new Set(prev.map((m) => m.id))
        const older = data.items.filter((m) => !existing.has(m.id))
        return [...older, ...prev]
      })
      setNextCursor(data.nextCursor)
      setHasMore(data.hasMore)
      requestAnimationFrame(() => {
        const c = scrollRef.current
        if (c) {
          c.scrollTop = c.scrollHeight - prevHeight + prevTop
        }
      })
    } catch (err) {
      // Подгрузка истории не критична, но сбой должен быть виден в консоли.
      logApiError('подгрузка истории треда', err)
    } finally {
      setLoadingOlder(false)
      loadingOlderRef.current = false
    }
  }, [orderId, hasMore, nextCursor])

  const handleScroll = useCallback(() => {
    const container = scrollRef.current
    if (!container) return
    if (container.scrollTop <= 80 && hasMore && !loadingOlderRef.current) {
      void loadOlder()
    }
  }, [hasMore, loadOlder])

  const handlePhotoSizeChange = async (messageId: number, attachmentId: number, photoSize: PhotoSize) => {
    const { data } = await client.patch<Attachment>(
      `/orders/${orderId}/messages/${messageId}/attachments/${attachmentId}/photo-size`, { photoSize },
    )
    setMessages((prev) => prev.map((message) => message.orderId === orderId && message.id === messageId
      ? { ...message, attachments: message.attachments.map((attachment) => attachment.id === attachmentId ? data : attachment) }
      : message))
    setLightbox((prev) => prev?.id === attachmentId ? { ...prev, photoSize: data.photoSize } : prev)
  }

  const handlePinnedSketchChange = async (messageId: number, pin: boolean) => {
    setUpdatingPinnedSketch(true)
    setSketchError(null)
    try {
      const { data } = await client.patch<Order>(`/orders/${orderId}`, {
        ...(pin ? { pinSketchMessageId: messageId } : { unpinSketchMessageId: messageId }),
      } satisfies UpdateOrderPayload)
      setOrder((prev) => prev?.id === orderId ? { ...prev, pinnedSketches: data.pinnedSketches } : prev)
      await refreshEvents()
    } catch (err) {
      logApiError('изменение закреплённого эскиза', err)
      setSketchError(describeApiError(err, 'Не удалось изменить закрепление эскиза'))
    } finally {
      setUpdatingPinnedSketch(false)
    }
  }

  const handlePrintPhotosChange = async (files: File[], removePhotoId?: number, inscriptions = false) => {
    if (savingPrintPhotoRef.current) return
    if (!files.length && removePhotoId === undefined) return
    setPrintPhotoError(null)
    if (files.some((file) => !isSupportedAttachment(file))) {
      setPrintPhotoError('Прикрепите изображение, PDF или DNG')
      return
    }
    const oversizedFile = files.find((file) => file.size > MAX_UPLOAD_BYTES)
    if (oversizedFile) {
      setPrintPhotoError(`Файл «${oversizedFile.name}» слишком большой: ${formatBytes(oversizedFile.size)}. Максимум ${MAX_UPLOAD_MB} МБ`)
      return
    }
    savingPrintPhotoRef.current = true
    setSavingPrintPhoto(true)
    try {
      const printPhotoKeys: string[] = []
      for (const file of files) {
        const form = new FormData()
        form.append('file', file)
        const { data } = await client.post<UploadResponse>('/uploads', form)
        printPhotoKeys.push(data.key)
      }
      const { data } = await client.patch<Order>(`/orders/${orderId}`, {
        ...(inscriptions ? { printInscriptionKeys: printPhotoKeys } : { printPhotoKeys }),
        productionTextSize,
        removePrintPhotoIds: removePhotoId === undefined ? undefined : [removePhotoId],
      } satisfies UpdateOrderPayload)
      setOrder((prev) => prev?.id === orderId ? { ...prev, printPhotos: data.printPhotos, printInscriptions: data.printInscriptions } : prev)
      await refreshEvents()
    } catch (err) {
      logApiError('сохранение фото для печати', err)
      setPrintPhotoError(describeApiError(err, 'Не удалось сохранить фото для печати'))
    } finally {
      savingPrintPhotoRef.current = false
      setSavingPrintPhoto(false)
    }
  }

  const jumpToPinnedSketch = async (targetId: number) => {
    if (loadingOlderRef.current) return
    jumpControllerRef.current?.abort()
    const controller = new AbortController()
    jumpControllerRef.current = controller
    loadingOlderRef.current = true
    setJumpingToSketchId(targetId)
    setSketchError(null)
    pendingScrollBottomRef.current = false
    try {
      let found = messages.some((message) => message.id === targetId)
      let cursor = nextCursor
      let more = hasMore
      const older: Message[] = []
      // Keep a contiguous history so normal scrolling still works after the jump.
      while (!found && more && cursor != null) {
        const { data } = await client.get<MessagesPage<Message>>(`/orders/${orderId}/messages`, {
          params: { limit: 100, before: cursor },
          signal: controller.signal,
        })
        older.unshift(...data.items)
        found = data.items.some((message) => message.id === targetId)
        more = data.hasMore
        if (data.nextCursor === cursor) break
        cursor = data.nextCursor
      }
      if (controller.signal.aborted) return
      if (!found) {
        setSketchError('Закреплённый эскиз не найден. Обновите страницу и попробуйте снова.')
        return
      }
      if (older.length) {
        setMessages((prev) => {
          const existing = new Set(prev.map((message) => message.id))
          return [...older.filter((message) => !existing.has(message.id)), ...prev]
        })
        setNextCursor(cursor)
        setHasMore(more)
      }
      setScrollTarget({ id: targetId })
    } catch (err) {
      if (!controller.signal.aborted) {
        logApiError('переход к закреплённому эскизу', err)
        setSketchError(describeApiError(err, 'Не удалось загрузить закреплённый эскиз'))
      }
    } finally {
      if (jumpControllerRef.current === controller) {
        jumpControllerRef.current = null
        loadingOlderRef.current = false
        setJumpingToSketchId(null)
      }
    }
  }

  useEffect(() => {
    setSketchError(null)
    setPrintPhotoError(null)
    setScrollTarget(null)
    return () => { jumpControllerRef.current?.abort() }
  }, [orderId])

  useEffect(() => {
    if (!scrollTarget) return
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(`order-message-${scrollTarget.id}`)
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: 'center', behavior: 'auto' })
    })
    return () => cancelAnimationFrame(frame)
  }, [scrollTarget])

  useEffect(() => {
    if (Number.isFinite(orderId)) {
      loadAll()
    }
  }, [orderId, loadAll])

  // Auto-scroll to bottom only on initial load or when a new message is appended.
  useEffect(() => {
    if (pendingScrollBottomRef.current) {
      listEndRef.current?.scrollIntoView({ behavior: 'auto' })
      pendingScrollBottomRef.current = false
    }
  }, [messages])

  const refreshOrderMeta = useCallback(async () => {
    try {
      const [orderRes, metricsRes, eventsRes] = await Promise.all([
        client.get<Order>(`/orders/${orderId}`),
        client.get<OrderMetrics>(`/orders/${orderId}/metrics`),
        client.get<OrderEvent[]>(`/orders/${orderId}/events`),
      ])
      setOrder(orderRes.data)
      const incomingComment = orderRes.data.bluesalesInfo?.comment ?? ''
      if (commentDraftRef.current === lastSavedCommentRef.current) {
        commentDraftRef.current = incomingComment
        lastSavedCommentRef.current = incomingComment
        setCommentDraft(incomingComment)
      }
      setMetrics(metricsRes.data)
      setEvents(eventsRes.data)
    } catch (err) {
      // Обновление шапки заказа не критично: сообщение уже отправлено.
      logApiError('обновление данных заказа', err)
    }
  }, [orderId])

  useEffect(() => {
    if (!Number.isFinite(orderId)) return
    let cancelled = false
    let timer: number | undefined
    const poll = async () => {
      await refreshOrderMeta()
      if (!cancelled) timer = window.setTimeout(poll, 3000)
    }
    timer = window.setTimeout(poll, 3000)
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [orderId, refreshOrderMeta])

  useEffect(() => {
    setRefreshLocked(false)
    if (refreshLockTimerRef.current !== undefined) {
      window.clearTimeout(refreshLockTimerRef.current)
      refreshLockTimerRef.current = undefined
    }
  }, [orderId])

  useEffect(() => {
    return () => {
      if (refreshLockTimerRef.current !== undefined) {
        window.clearTimeout(refreshLockTimerRef.current)
      }
    }
  }, [])

  const handleRefreshFromBs = async () => {
    if (!order || refreshingFromBs || refreshLocked) return
    setRefreshingFromBs(true)
    setSendError(null)
    try {
      await client.post(`/orders/${orderId}/refresh`)
      setRefreshLocked(true)
      refreshLockTimerRef.current = window.setTimeout(() => {
        setRefreshLocked(false)
        refreshLockTimerRef.current = undefined
      }, 30_000)
    } catch (err) {
      logApiError('обновление заказа из BlueSales', err)
      setSendError(describeApiError(err, 'Не удалось поставить обновление в очередь'))
    } finally {
      setRefreshingFromBs(false)
    }
  }

  const orderStatusOptions = useMemo(() => {
    const options = [...orderStatuses]
    if (
      order?.orderStatusId != null &&
      order.orderStatus &&
      !options.some((status) => status.id === order.orderStatusId)
    ) {
      options.push({
        id: order.orderStatusId,
        name: order.orderStatus,
        sortOrder: Number.MAX_SAFE_INTEGER,
        showTimeInStatus: false,
        alertAfterMinutes: null,
        closesSketch: false,
        assignSketchDesigner: false,
        assignRevisionDesigner: false,
      })
    }
    return options
  }, [orderStatuses, order?.orderStatusId, order?.orderStatus])

  const handleOrderStatusChange = async (statusId: number) => {
    if (!order) return
    const nextName =
      orderStatusOptions.find((s) => s.id === statusId)?.name ?? order.orderStatus
    const prev = order
    setUpdatingOrderStatus(true)
    setOrder({
      ...order,
      orderStatusId: statusId,
      orderStatus: nextName ?? null,
      orderStatusSync: {
        state: 'pending',
        attempts: 0,
        lastError: null,
      },
    })
    try {
      const { data } = await client.patch<Order>(`/orders/${orderId}/order-status`, {
        statusId,
      })
      setOrder(data)
      void refreshEvents()
    } catch (err) {
      logApiError('изменение статуса заказа', err)
      setOrder(prev)
      setSendError(describeApiError(err, 'Не удалось изменить статус заказа'))
    } finally {
      setUpdatingOrderStatus(false)
    }
  }

  const handleResponsibleChange = async (
    field: 'sketchDesignerId' | 'revisionDesignerId',
    userId: number | '',
  ) => {
    if (!order || !canReassignResponsible) return
    setUpdatingResponsible(true)
    try {
      const payload: UpdateOrderPayload = {
        [field]: userId === '' ? null : userId,
      }
      const { data } = await client.patch<Order>(`/orders/${orderId}`, payload)
      setOrder(data)
      void refreshEvents()
    } catch (err) {
      logApiError('изменение ответственного', err)
      setSendError(describeApiError(err, 'Не удалось изменить ответственного'))
    } finally {
      setUpdatingResponsible(false)
    }
  }

  const handleDialogLinkChange = async (dialogLink: string) => {
    if (!order) return
    setUpdatingDialogLink(true)
    try {
      const { data } = await client.patch<Order>(`/orders/${orderId}`, {
        dialogLink: dialogLink.trim() ? dialogLink.trim() : null,
      })
      setOrder(data)
      void refreshEvents()
    } catch (err) {
      logApiError('сохранение ссылки на диалог BS', err)
      setSendError(describeApiError(err, 'Не удалось сохранить поле "Даилог BS"'))
    } finally {
      setUpdatingDialogLink(false)
    }
  }

  const applyCommentDraft = (value: string) => {
    commentDraftRef.current = value
    setCommentDraft(value)
  }

  const handleSaveComment = async () => {
    if (!order) return
    setSavingComment(true)
    try {
      const { data } = await client.patch<Order>(`/orders/${orderId}/comment`, {
        comment: commentDraft,
      })
      setOrder(data)
      const saved = data.bluesalesInfo?.comment ?? ''
      commentDraftRef.current = saved
      lastSavedCommentRef.current = saved
      setCommentDraft(saved)
      void refreshEvents()
    } catch (err) {
      logApiError('сохранение комментария', err)
      setSendError(describeApiError(err, 'Не удалось сохранить комментарий в BlueSales'))
    } finally {
      setSavingComment(false)
    }
  }

  const handleSaveNote = async () => {
    if (!order) return
    setSavingNote(true)
    try {
      const { data } = await client.patch<Order>(`/orders/${orderId}`, {
        note: noteDraft.trim() ? noteDraft.trim() : null,
      } satisfies UpdateOrderPayload)
      setOrder(data)
      setNoteDraft(data.note ?? '')
      void refreshEvents()
    } catch (err) {
      logApiError('сохранение примечания', err)
      setSendError(describeApiError(err, 'Не удалось сохранить примечание'))
    } finally {
      setSavingNote(false)
    }
  }

  const handleSaveSketchDates = async (
    sketchStartedAt: string | null,
    sketchReadyAt: string | null,
  ) => {
    if (!order) return
    setSavingSketchDates(true)
    try {
      const { data } = await client.patch<Order>(`/orders/${orderId}`, {
        sketchStartedAt,
        sketchReadyAt,
      } satisfies UpdateOrderPayload)
      setOrder(data)
      void refreshEvents()
    } catch (err) {
      logApiError('сохранение сроков эскиза', err)
      setSendError(describeApiError(err, 'Не удалось сохранить сроки эскиза'))
    } finally {
      setSavingSketchDates(false)
    }
  }

  const openEdit = () => {
    if (!order) return
    setEditNumber(order.orderNumber)
    setEditTitle(order.title || '')
    setEditDialogLink(order.dialogLink ?? '')
    setEditSketchDesignerId(order.sketchDesigner?.id ?? '')
    setEditRevisionDesignerId(order.revisionDesigner?.id ?? '')
    setEditError(null)
    setEditOpen(true)
  }

  const handleSaveEdit = async () => {
    if (!order || !editNumber.trim()) return
    setSavingEdit(true)
    setEditError(null)
    try {
      const payload: UpdateOrderPayload = {
        orderNumber: editNumber.trim(),
        title: editTitle.trim(),
        dialogLink: editDialogLink.trim() ? editDialogLink.trim() : null,
        ...(canReassignResponsible
          ? {
              sketchDesignerId: editSketchDesignerId === '' ? null : editSketchDesignerId,
              revisionDesignerId:
                editRevisionDesignerId === '' ? null : editRevisionDesignerId,
            }
          : {}),
      }
      const { data } = await client.patch<Order>(`/orders/${orderId}`, payload)
      setOrder(data)
      void refreshEvents()
      setEditOpen(false)
    } catch (err) {
      logApiError('сохранение заказа', err)
      const status = (err as AxiosError)?.response?.status
      setEditError(
        status === 409
          ? 'Заказ с таким номером уже существует'
          : describeApiError(err, 'Не удалось сохранить изменения'),
      )
    } finally {
      setSavingEdit(false)
    }
  }

  const handleDelete = async () => {
    if (!order) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await client.delete(`/orders/${orderId}`)
      navigate('/orders', { replace: true })
    } catch (err) {
      logApiError('удаление заказа', err)
      const status = (err as AxiosError)?.response?.status
      setDeleteError(
        status === 409
          ? 'Заказ ещё существует в BlueSales — удалите его сначала там, иначе синхронизация создаст его заново'
          : status === 403
            ? 'Недостаточно прав для удаления заказа'
            : describeApiError(err, 'Не удалось удалить заказ'),
      )
    } finally {
      setDeleting(false)
    }
  }

  const addFiles = useCallback((files: FileList | File[]) => {
    const attachments = Array.from(files).filter(isSupportedAttachment)
    if (attachments.length === 0) return

    // Отсекаем слишком большие файлы сразу: иначе пользователь ждёт заливку,
    // которую сервер всё равно отклонит с 413.
    const tooBig = attachments.filter((file) => file.size > MAX_UPLOAD_BYTES)
    const accepted = attachments.filter((file) => file.size <= MAX_UPLOAD_BYTES)
    if (tooBig.length > 0) {
      setSendError(
        `Лимит ${MAX_UPLOAD_MB} МБ на файл. Не прикреплено: ` +
          tooBig.map((file) => `${file.name} (${formatBytes(file.size)})`).join(', '),
      )
    }
    if (accepted.length === 0) return

    setPendingAttachments((prev) => [
      ...prev,
      ...accepted.map((file) => ({
        id: `${file.name}-${file.size}-${Date.now()}-${Math.random()}`,
        file,
        previewUrl: isPdfFile(file) || isDngFile(file) ? null : URL.createObjectURL(file),
      })),
    ])
  }, [])

  const removePending = (id: string) => {
    setPendingAttachments((prev) => {
      const target = prev.find((p) => p.id === id)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return prev.filter((p) => p.id !== id)
    })
  }

  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments
  }, [pendingAttachments])

  // Clean up object URLs on unmount.
  useEffect(() => {
    return () => {
      pendingAttachmentsRef.current.forEach((p) => {
        if (p.previewUrl) URL.revokeObjectURL(p.previewUrl)
      })
    }
  }, [])

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const items = e.clipboardData?.files
    if (items && items.length > 0) {
      const attachments = Array.from(items).filter(isSupportedAttachment)
      if (attachments.length > 0) {
        e.preventDefault()
        addFiles(attachments)
      }
    }
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(false)
    if (e.dataTransfer?.files?.length) {
      addFiles(e.dataTransfer.files)
    }
  }

  // Map each resolved REVISION_REQUEST id to the time (in seconds) it took to
  // resolve, derived from the first REVISION_ANSWER that replies to it.
  const resolutionByRequestId = useMemo(() => {
    const requestById = new Map<number, Message>()
    for (const m of messages) {
      if (m.kind === 'REVISION_REQUEST') requestById.set(m.id, m)
    }
    const result = new Map<number, number>()
    for (const m of messages) {
      if (m.kind !== 'REVISION_ANSWER' || m.answerToId == null) continue
      const request = requestById.get(m.answerToId)
      if (!request) continue
      const seconds =
        (new Date(m.createdAt).getTime() - new Date(request.createdAt).getTime()) /
        1000
      if (Number.isNaN(seconds) || seconds < 0) continue
      // Keep the earliest answer if multiple exist.
      if (!result.has(request.id) || seconds < result.get(request.id)!) {
        result.set(request.id, seconds)
      }
    }
    return result
  }, [messages])

  // Единая лента: сообщения + системные события, отсортированные по времени.
  // События вне загруженного окна сообщений (когда есть ещё более старые
  // сообщения) скрываем, чтобы они не «висели» вверху без контекста —
  // они появятся по мере подгрузки истории.
  const timeline = useMemo(() => {
    type TimelineItem =
      | { type: 'message'; key: string; at: number; message: Message }
      | { type: 'event'; key: string; at: number; event: OrderEvent }

    const items: TimelineItem[] = messages.map((m) => ({
      type: 'message',
      key: `m-${m.id}`,
      at: new Date(m.createdAt).getTime(),
      message: m,
    }))

    const oldestLoadedAt = messages.length
      ? new Date(messages[0].createdAt).getTime()
      : null

    for (const e of events) {
      const at = new Date(e.createdAt).getTime()
      if (hasMore && oldestLoadedAt != null && at < oldestLoadedAt) continue
      items.push({ type: 'event', key: `e-${e.id}`, at, event: e })
    }

    items.sort((a, b) => {
      if (a.at !== b.at) return a.at - b.at
      // При равном времени показываем сообщение раньше вызванного им события.
      if (a.type === b.type) return 0
      return a.type === 'message' ? -1 : 1
    })
    return items
  }, [messages, events, hasMore])

  const canSend = (body.trim().length > 0 || pendingAttachments.length > 0) && !sending

  const handleSend = async () => {
    if (!canSend) return
    setSending(true)
    setSendError(null)
    try {
      // 1) Upload each attachment, collecting keys. Файлы идут по одному,
      // поэтому в ошибке важно указать, какой именно файл не доехал.
      const attachmentKeys: string[] = []
      for (const [index, attachment] of pendingAttachments.entries()) {
        const form = new FormData()
        form.append('file', attachment.file)
        try {
          const { data } = await client.post<UploadResponse>('/uploads', form)
          attachmentKeys.push(data.key)
        } catch (err) {
          logApiError(`загрузка "${attachment.file.name}"`, err)
          const position =
            pendingAttachments.length > 1
              ? ` ${index + 1} из ${pendingAttachments.length}`
              : ''
          setSendError(
            describeApiError(
              err,
              `Не удалось загрузить файл${position} «${attachment.file.name}» ` +
                `(${formatBytes(attachment.file.size)})`,
            ),
          )
          return
        }
      }

      // 2) Post the message.
      try {
        const { data: created } = await client.post<Message>(
          `/orders/${orderId}/messages`,
          {
            body: body.trim() || undefined,
            kind: 'NORMAL',
            attachmentKeys: attachmentKeys.length ? attachmentKeys : undefined,
          },
        )

        pendingScrollBottomRef.current = true
        setMessages((prev) => [...prev, created])
        // Reset composer.
        pendingAttachments.forEach((p) => {
          if (p.previewUrl) URL.revokeObjectURL(p.previewUrl)
        })
        setPendingAttachments([])
        setBody('')
        refreshOrderMeta()
      } catch (err) {
        logApiError('отправка сообщения в тред заказа', err)
        setSendError(describeApiError(err, 'Не удалось отправить сообщение'))
      }
    } finally {
      setSending(false)
    }
  }

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
        <CircularProgress />
      </Box>
    )
  }

  if (error || !order) {
    return (
      <Box>
        <Button startIcon={<ArrowBackIcon />} onClick={() => navigate('/orders')}>
          К заказам
        </Button>
        <Alert severity="error" sx={{ mt: 2 }}>
          {error ?? 'Заказ не найден'}
        </Alert>
      </Box>
    )
  }

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'row',
        gap: 2,
        flexGrow: 1,
        alignItems: 'stretch',
        // Fill the viewport height under the AppBar so the messenger feels native.
        // AppBar is 56px on mobile / 64px from sm up; container padding differs too.
        height: {
          xs: 'calc(100dvh - 56px - 32px)',
          sm: 'calc(100vh - 64px - 48px)',
        },
      }}
    >
      {/* Chat column */}
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          flexGrow: 1,
          minWidth: 0,
        }}
      >
      {/* Header */}
      <Paper variant="outlined" sx={{ p: 2, mb: 2, borderRadius: 1.5 }}>
        <Stack
          direction={{ xs: 'column', md: 'row' }}
          spacing={2}
          alignItems={{ xs: 'flex-start', md: 'center' }}
          justifyContent="space-between"
        >
          <Stack direction="row" spacing={1.5} alignItems="center">
            <IconButton
              onClick={() => navigate('/orders')}
              size="small"
              sx={{
                bgcolor: `${BRAND.pale}66`,
                '&:hover': { bgcolor: `${BRAND.pale}` },
              }}
            >
              <ArrowBackIcon />
            </IconButton>
            <Box>
              <Stack direction="row" spacing={0.5} alignItems="center" flexWrap="wrap" useFlexGap>
                <Typography variant="h6" sx={{ fontWeight: 800 }}>
                  Заказ {order.orderNumber}
                </Typography>
                <Tooltip title="Редактировать заказ">
                  <IconButton size="small" onClick={openEdit}>
                    <EditIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
                {order.source === 'BLUESALES' && (
                  <Tooltip
                    title={
                      order.bluesalesInfo?.lastSyncedAt
                        ? `Последняя синхронизация: ${formatDateTime(order.bluesalesInfo.lastSyncedAt)}`
                        : 'Подтянуть данные из BlueSales'
                    }
                  >
                    <span>
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={
                          refreshingFromBs ? (
                            <CircularProgress size={14} color="inherit" />
                          ) : (
                            <RefreshIcon fontSize="small" />
                          )
                        }
                        onClick={() => void handleRefreshFromBs()}
                        disabled={refreshingFromBs || refreshLocked}
                      >
                        Обновить заказ
                      </Button>
                    </span>
                  </Tooltip>
                )}
              </Stack>
              {!!order.systemTags?.length && (
                <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mt: 1, mb: 0.5 }}>
                  <Typography variant="caption" color="text.secondary">Системные метки:</Typography>
                  {order.systemTags.map((tag) => {
                    const remaining = tag.scheduledAt ? new Date(tag.scheduledAt).getTime() - Date.now() : 0
                    const wait = remaining > 0 ? `через ${Math.ceil(remaining / 3_600_000)} ч.` : 'срок ожидания истёк'
                    const action = tag.kind === 'ATTACHMENT_CLEANUP'
                      ? tag.completedAt ? 'Вложения удалены из БД; удаление файлов поставлено в очередь хранилища.' : `Удаление ${wait}. Дата: ${formatDateTime(tag.scheduledAt!)}.`
                      : tag.completedAt ? 'Заказ переведён в статус «Доставлен».' : 'Запланирован перевод в статус «Доставлен».'
                    return (
                      <Tooltip key={tag.id} title={`Метка установлена: ${formatDateTime(tag.markedAt)}. ${action}${!tag.completedAt && !tag.actionEnabled ? ' Автоматическое действие отключено.' : ''}`}>
                        <Chip size="small" label={tag.name} sx={{ bgcolor: 'grey.200', color: 'grey.700' }} />
                      </Tooltip>
                    )
                  })}
                </Stack>
              )}
              <Typography variant="body2" color="text.secondary">
                {order.title || 'Без названия'}
              </Typography>
            </Box>
          </Stack>

          <Stack
            direction={{ xs: 'row', sm: 'row' }}
            spacing={2}
            alignItems="center"
            sx={{ width: { xs: '100%', md: 'auto' } }}
            justifyContent={{ xs: 'space-between', md: 'flex-end' }}
          >
            <Stack
              direction="row"
              spacing={2}
              sx={{
                px: 2,
                py: 1,
                borderRadius: 1.5,
                bgcolor: `${BRAND.pale}55`,
              }}
            >
              <Box sx={{ textAlign: 'center' }}>
                <Typography variant="h6" sx={{ fontWeight: 800, color: BRAND.deep }}>
                  {metrics?.revisionCount ?? 0}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  число правок
                </Typography>
              </Box>
              <Box sx={{ textAlign: 'center' }}>
                <Typography variant="h6" sx={{ fontWeight: 800, color: BRAND.deep }}>
                  {formatDuration(metrics?.avgRevisionSeconds)}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  среднее время правки
                </Typography>
              </Box>
            </Stack>

            <Tooltip title="Информация и артикулы заказа">
              <IconButton
                onClick={() => setInfoOpen(true)}
                sx={{
                  display: { xs: 'inline-flex', lg: 'none' },
                  bgcolor: `${BRAND.pale}66`,
                  '&:hover': { bgcolor: `${BRAND.pale}` },
                }}
              >
                <InfoOutlinedIcon />
              </IconButton>
            </Tooltip>
          </Stack>
        </Stack>
      </Paper>

      {/* Message list */}
      {sketchError && (
        <Alert severity="error" sx={{ mb: 1 }} onClose={() => setSketchError(null)}>{sketchError}</Alert>
      )}
      {(order.pinnedSketches?.length ?? 0) > 0 && (
        <Stack
          direction="row"
          spacing={0.75}
          useFlexGap
          flexWrap="wrap"
          sx={{ mb: 1, flexShrink: 0 }}
        >
          {order.pinnedSketches!.map((pin) => (
            <Chip
              key={pin.messageId}
              size="small"
              icon={
                jumpingToSketchId === pin.messageId
                  ? <CircularProgress size={14} color="inherit" />
                  : <PushPinIcon />
              }
              label={`Закреплено ${pin.photoCount} фото ${formatPinDate(pin.createdAt)}`}
              onClick={() => void jumpToPinnedSketch(pin.messageId)}
              disabled={jumpingToSketchId != null || loadingOlder}
              sx={{ fontWeight: 700 }}
            />
          ))}
        </Stack>
      )}
      <Paper
        ref={scrollRef}
        onScroll={handleScroll}
        variant="outlined"
        sx={{
          flexGrow: 1,
          overflowY: 'auto',
          p: 2,
          borderRadius: 1.5,
          background: `linear-gradient(180deg, ${BRAND.pale}40, ${BRAND.pale}1a)`,
        }}
      >
        {hasMore && (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 1 }}>
            {loadingOlder ? (
              <CircularProgress size={20} />
            ) : (
              <Button size="small" onClick={() => void loadOlder()}>
                Загрузить ещё
              </Button>
            )}
          </Box>
        )}
        {timeline.length === 0 ? (
          <Box
            sx={{
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Typography color="text.secondary">
              Сообщений пока нет. Начните переписку.
            </Typography>
          </Box>
        ) : (
          timeline.map((item) =>
            item.type === 'message' ? (
              <MessageBubble
                key={item.key}
                message={item.message}
                ownSide={isOwnSide(item.message.author.id, user?.id)}
                onOpenImage={setLightbox}
                onPhotoSizeChange={handlePhotoSizeChange}
                onSendPhoto={order.source === 'BLUESALES' ? setSendPhoto : undefined}
                resolvedSeconds={resolutionByRequestId.get(item.message.id) ?? null}
                isPinned={(order.pinnedSketches ?? []).some((pin) => pin.messageId === item.message.id)}
                updatingPinnedSketch={updatingPinnedSketch}
                onTogglePinnedSketch={() => {
                  const pinned = (order.pinnedSketches ?? []).some((pin) => pin.messageId === item.message.id)
                  void handlePinnedSketchChange(item.message.id, !pinned)
                }}
              />
            ) : (
              <SystemEventRow key={item.key} event={item.event} />
            ),
          )
        )}
        <div ref={listEndRef} />
      </Paper>

      {/* Composer */}
      <Paper
        variant="outlined"
        onPaste={handlePaste}
        onDragOver={(e) => {
          e.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        sx={{
          p: 1.5,
          mt: 2,
          borderRadius: 1.5,
          border: dragOver ? '2px dashed' : undefined,
          borderColor: dragOver ? 'primary.main' : undefined,
          bgcolor: dragOver ? `${BRAND.pale}33` : undefined,
        }}
      >
        {sendError && (
          <Alert severity="error" sx={{ mb: 1 }} onClose={() => setSendError(null)}>
            {sendError}
          </Alert>
        )}

        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
          Правка начинается в статусе «Правки у художника» и завершается в статусе «Правка готова».
        </Typography>

        {pendingAttachments.length > 0 && (
          <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', mb: 1, gap: 1 }}>
            {pendingAttachments.map((attachment) => (
              <Box key={attachment.id} sx={{ position: 'relative' }}>
                {isPdfFile(attachment.file) ? (
                  <PdfAttachmentPreview bytes={attachment.file.size} size={72} />
                ) : isDngFile(attachment.file) ? (
                  <DngAttachmentPreview
                    bytes={attachment.file.size}
                    filename={attachment.file.name}
                    size={72}
                  />
                ) : isHeicFile(attachment.file) ? (
                  <Box
                    sx={{
                      width: 72,
                      height: 72,
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 0.5,
                      borderRadius: 1,
                      border: '1px solid rgba(0,0,0,0.12)',
                      bgcolor: 'action.hover',
                    }}
                  >
                    <ImageIcon color="action" />
                    <Typography variant="caption">HEIC</Typography>
                  </Box>
                ) : (
                  <Box
                    component="img"
                    src={attachment.previewUrl ?? undefined}
                    alt={attachment.file.name}
                    sx={{
                      display: 'block',
                      width: 72,
                      height: 72,
                      objectFit: 'cover',
                      borderRadius: 1,
                      border: '1px solid rgba(0,0,0,0.12)',
                    }}
                  />
                )}
                {!isPdfFile(attachment.file) && (
                  <AttachmentSizeBadge bytes={attachment.file.size} />
                )}
                <IconButton
                  size="small"
                  onClick={() => removePending(attachment.id)}
                  sx={{
                    position: 'absolute',
                    top: -8,
                    right: -8,
                    bgcolor: 'background.paper',
                    border: '1px solid rgba(0,0,0,0.12)',
                    '&:hover': { bgcolor: 'background.paper' },
                  }}
                >
                  <CloseIcon sx={{ fontSize: 14 }} />
                </IconButton>
              </Box>
            ))}
          </Stack>
        )}

        <Stack direction="row" spacing={1} alignItems="flex-end">
          <Tooltip title="Прикрепить изображение, PDF или DNG">
            <IconButton onClick={() => fileInputRef.current?.click()}>
              <ImageIcon />
            </IconButton>
          </Tooltip>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,.heic,.heif,application/pdf,.pdf,image/dng,image/x-adobe-dng,.dng"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files)
              e.target.value = ''
            }}
          />
          <TextField
            placeholder="Напишите сообщение… (можно вставить или перетащить файл)"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            multiline
            maxRows={6}
            fullWidth
            size="small"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault()
                handleSend()
              }
            }}
          />
          <Button
            variant="contained"
            aria-label="Отправить"
            endIcon={
              sending ? (
                <CircularProgress size={16} color="inherit" />
              ) : (
                <SendIcon />
              )
            }
            disabled={!canSend}
            onClick={handleSend}
            sx={{
              color: '#fff',
              flexShrink: 0,
              minWidth: { xs: 0, sm: 'auto' },
              px: { xs: 1.5, sm: 2.25 },
              '& .MuiButton-endIcon': {
                color: '#fff',
                ml: { xs: 0, sm: 1 },
              },
              '&.Mui-disabled': { color: 'rgba(255,255,255,0.6)' },
            }}
          >
            <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>
              Отправить
            </Box>
          </Button>
        </Stack>
      </Paper>
      </Box>

      {/* Right info panel (desktop) */}
      <OrderInfoPanel
        order={order}
        savingPrintPhoto={savingPrintPhoto}
        printPhotoError={printPhotoError}
        textSize={productionTextSize}
        onTextSizeChange={(size) => {
          setProductionTextSize(size)
          try {
            window.localStorage.setItem(PRODUCTION_TEXT_SIZE_KEY, size)
          } catch {
            /* ignore quota / private mode */
          }
        }}
        onAddPrintPhotos={(files, inscriptions) => void handlePrintPhotosChange(files, undefined, inscriptions)}
        onRemovePrintPhoto={(photoId) => void handlePrintPhotosChange([], photoId)}
        onOpenImage={setLightbox}
        orderStatusOptions={orderStatusOptions}
        sketchDesignerAssignees={sketchDesignerAssignees}
        revisionDesignerAssignees={revisionDesignerAssignees}
        canReassignResponsible={canReassignResponsible}
        updatingOrderStatus={updatingOrderStatus}
        updatingResponsible={updatingResponsible}
        updatingDialogLink={updatingDialogLink}
        onOrderStatusChange={(statusId) => {
          void handleOrderStatusChange(statusId)
        }}
        onResponsibleChange={(field, userId) => {
          void handleResponsibleChange(field, userId)
        }}
        onDialogLinkChange={(dialogLink) => {
          void handleDialogLinkChange(dialogLink)
        }}
      />

      {/* Right articles panel (desktop) */}
      <OrderArticlesPanel
        articles={order.articles ?? []}
        tags={order.lead?.tags ?? []}
        noteDraft={noteDraft}
        commentDraft={commentDraft}
        canEditComment={order.source === 'BLUESALES'}
        commentChanged={commentDraft.trim() !== (order.bluesalesInfo?.comment ?? '')}
        sketchStartedAt={order.sketchStartedAt}
        sketchReadyAt={order.sketchReadyAt}
        savingNote={savingNote}
        savingComment={savingComment}
        savingSketchDates={savingSketchDates}
        onNoteDraftChange={setNoteDraft}
        onSaveNote={() => {
          void handleSaveNote()
        }}
        onCommentDraftChange={applyCommentDraft}
        onSaveComment={() => {
          void handleSaveComment()
        }}
        onSaveSketchDates={(startedAt, readyAt) => {
          void handleSaveSketchDates(startedAt, readyAt)
        }}
      />

      {/* Info + articles panels as a drawer (mobile / tablet) */}
      <Drawer
        anchor="right"
        open={infoOpen}
        onClose={() => setInfoOpen(false)}
        sx={{ display: { xs: 'block', lg: 'none' } }}
        PaperProps={{ sx: { width: { xs: '88%', sm: 360 }, maxWidth: 420 } }}
      >
        <OrderInfoPanel
          inDrawer
          order={order}
          savingPrintPhoto={savingPrintPhoto}
          printPhotoError={printPhotoError}
          textSize={productionTextSize}
          onTextSizeChange={(size) => {
            setProductionTextSize(size)
            try {
              window.localStorage.setItem(PRODUCTION_TEXT_SIZE_KEY, size)
            } catch {
              /* ignore quota / private mode */
            }
          }}
          onAddPrintPhotos={(files, inscriptions) => void handlePrintPhotosChange(files, undefined, inscriptions)}
          onRemovePrintPhoto={(photoId) => void handlePrintPhotosChange([], photoId)}
          onOpenImage={(image) => {
            setInfoOpen(false)
            setLightbox(image)
          }}
          orderStatusOptions={orderStatusOptions}
          sketchDesignerAssignees={sketchDesignerAssignees}
          revisionDesignerAssignees={revisionDesignerAssignees}
          canReassignResponsible={canReassignResponsible}
          updatingOrderStatus={updatingOrderStatus}
          updatingResponsible={updatingResponsible}
          updatingDialogLink={updatingDialogLink}
          onOrderStatusChange={(statusId) => {
            void handleOrderStatusChange(statusId)
          }}
          onResponsibleChange={(field, userId) => {
            void handleResponsibleChange(field, userId)
          }}
          onDialogLinkChange={(dialogLink) => {
            void handleDialogLinkChange(dialogLink)
          }}
        />
        <Divider />
        <OrderArticlesPanel
          inDrawer
          articles={order.articles ?? []}
          tags={order.lead?.tags ?? []}
          noteDraft={noteDraft}
          commentDraft={commentDraft}
          canEditComment={order.source === 'BLUESALES'}
          commentChanged={commentDraft.trim() !== (order.bluesalesInfo?.comment ?? '')}
          sketchStartedAt={order.sketchStartedAt}
          sketchReadyAt={order.sketchReadyAt}
          savingNote={savingNote}
          savingComment={savingComment}
          savingSketchDates={savingSketchDates}
          onNoteDraftChange={setNoteDraft}
          onSaveNote={() => {
            void handleSaveNote()
          }}
          onCommentDraftChange={applyCommentDraft}
          onSaveComment={() => {
            void handleSaveComment()
          }}
          onSaveSketchDates={(startedAt, readyAt) => {
            void handleSaveSketchDates(startedAt, readyAt)
          }}
        />
      </Drawer>

      {/* Edit order dialog */}
      <Dialog
        open={editOpen}
        onClose={() => !savingEdit && setEditOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>Редактирование заказа</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {editError && <Alert severity="error">{editError}</Alert>}
            <TextField
              label="Номер заказа"
              value={editNumber}
              onChange={(e) => setEditNumber(e.target.value)}
              required
              fullWidth
              autoFocus
            />
            <TextField
              label="Наименование (необязательно)"
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              fullWidth
            />
            <TextField
              label="Даилог BS (ссылка)"
              value={editDialogLink}
              onChange={(e) => setEditDialogLink(e.target.value)}
              fullWidth
            />
            <TextField
              select
              label="Художник эскиза"
              value={editSketchDesignerId === '' ? '' : String(editSketchDesignerId)}
              onChange={(e) =>
                setEditSketchDesignerId(e.target.value ? Number(e.target.value) : '')
              }
              fullWidth
              disabled={!canReassignResponsible}
            >
              <MenuItem value="">Не назначен</MenuItem>
              {editSketchDesignerId !== '' &&
                !sketchDesignerAssignees.some(
                  (assignee) => assignee.id === editSketchDesignerId,
                ) && (
                  <MenuItem value={String(editSketchDesignerId)}>
                    {order.sketchDesigner?.name ?? `Пользователь #${editSketchDesignerId}`}
                  </MenuItem>
                )}
              {sketchDesignerAssignees.map((assignee) => (
                <MenuItem key={assignee.id} value={String(assignee.id)}>
                  {assignee.name}
                </MenuItem>
              ))}
            </TextField>
            <TextField
              select
              label="Художник правок"
              value={editRevisionDesignerId === '' ? '' : String(editRevisionDesignerId)}
              onChange={(e) =>
                setEditRevisionDesignerId(e.target.value ? Number(e.target.value) : '')
              }
              fullWidth
              disabled={!canReassignResponsible}
              helperText={
                canReassignResponsible
                  ? 'Назначайте ответственных по ролям'
                  : 'Только просмотр: нужен скоуп на изменение ответственных'
              }
            >
              <MenuItem value="">Не назначен</MenuItem>
              {editRevisionDesignerId !== '' &&
                !revisionDesignerAssignees.some(
                  (assignee) => assignee.id === editRevisionDesignerId,
                ) && (
                  <MenuItem value={String(editRevisionDesignerId)}>
                    {order.revisionDesigner?.name ?? `Пользователь #${editRevisionDesignerId}`}
                  </MenuItem>
                )}
              {revisionDesignerAssignees.map((assignee) => (
                <MenuItem key={assignee.id} value={String(assignee.id)}>
                  {assignee.name}
                </MenuItem>
              ))}
            </TextField>
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          {user?.role === 'ADMIN' && (
            <Button
              color="error"
              startIcon={<DeleteOutlineIcon />}
              onClick={() => {
                setDeleteError(null)
                setConfirmDeleteOpen(true)
              }}
              disabled={savingEdit}
              sx={{ mr: 'auto' }}
            >
              Удалить заказ
            </Button>
          )}
          <Button onClick={() => setEditOpen(false)} disabled={savingEdit}>
            Отмена
          </Button>
          <Button
            variant="contained"
            onClick={handleSaveEdit}
            disabled={savingEdit || !editNumber.trim()}
            startIcon={
              savingEdit ? <CircularProgress size={18} color="inherit" /> : null
            }
          >
            Сохранить
          </Button>
        </DialogActions>
      </Dialog>

      {/* Delete order confirmation */}
      <Dialog
        open={confirmDeleteOpen}
        onClose={() => !deleting && setConfirmDeleteOpen(false)}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>Удалить заказ {order.orderNumber}?</DialogTitle>
        <DialogContent>
          <Stack spacing={2}>
            {deleteError && <Alert severity="error">{deleteError}</Alert>}
            <Typography variant="body2">
              Вместе с заказом безвозвратно удалятся переписка со всеми
              вложениями, правки ({order.revisionCount}) и история изменений.
              Отменить это будет нельзя.
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Удалять стоит только заказы, которых уже нет в BlueSales. Если
              заказ там ещё существует, удаление будет отклонено — синхронизация
              всё равно создала бы его заново.
            </Typography>
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setConfirmDeleteOpen(false)} disabled={deleting}>
            Отмена
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={() => void handleDelete()}
            disabled={deleting}
            startIcon={
              deleting ? <CircularProgress size={18} color="inherit" /> : null
            }
          >
            Удалить
          </Button>
        </DialogActions>
      </Dialog>

      {sendPhoto && (
        <SketchSendDialog
          order={order} photo={sendPhoto} statuses={orderStatusOptions}
          onClose={() => setSendPhoto(null)}
          onSent={(result) => {
            setSendPhoto(null)
            setPhotoResult(result)
            void refreshOrderMeta()
          }}
        />
      )}
      <Snackbar
        open={!!photoResult} autoHideDuration={photoResult?.warning ? null : 4000}
        anchorOrigin={{ vertical: 'top', horizontal: 'center' }}
        onClose={() => setPhotoResult(null)}
      >
        <Alert severity={photoResult?.warning ? 'warning' : 'success'} onClose={() => setPhotoResult(null)}>
          {photoResult?.warning || 'Фото и сообщение отправлены в BlueSales'}
        </Alert>
      </Snackbar>

      {/* Lightbox */}
      {lightbox && (
        <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
      )}
    </Box>
  )
}
