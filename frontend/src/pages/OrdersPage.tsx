import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type UIEvent,
} from 'react'
import {
  Alert,
  Autocomplete,
  Badge,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  FormControlLabel,
  InputAdornment,
  List,
  ListItemButton,
  ListItemText,
  Paper,
  Stack,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import SearchIcon from '@mui/icons-material/Search'
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline'
import CheckIcon from '@mui/icons-material/Check'
import EditNoteIcon from '@mui/icons-material/EditNote'
import ViewWeekIcon from '@mui/icons-material/ViewWeek'
import SyncAltIcon from '@mui/icons-material/SyncAlt'
import PeopleAltIcon from '@mui/icons-material/PeopleAlt'
import AccessTimeIcon from '@mui/icons-material/AccessTime'
import LocalFireDepartmentIcon from '@mui/icons-material/LocalFireDepartment'
import { useNavigate } from 'react-router-dom'
import client from '../api/client'
import { describeApiError, logApiError } from '../api/errors'
import { useAuth } from '../auth/AuthContext'
import type {
  BluesalesStatusOption,
  BluesalesTag,
  Order,
  OrderCountry,
  OrderAssigneesResponse,
  OrderFilterOptions,
  OrderStatusSyncResponse,
  OrdersBoardSettings,
  OrdersColumnResponse,
} from '../api/types'
import {
  formatDateTime,
  formatDuration,
  formatDurationShort,
  formatLastActivity,
  isDesignerRole,
} from '../utils'

const NO_ORDER_STATUS_COLUMN_ID = -1

// Статус заказа, для которого можно отключить фильтр по художникам.
const SKETCH_STATUS_NAME = 'Готовим эскиз'

function isSketchStatusName(name: string | undefined): boolean {
  return (name ?? '').trim().toLowerCase() === SKETCH_STATUS_NAME.toLowerCase()
}

// Сколько заказов запрашиваем у сервера за одну «страницу» колонки.
const PAGE_SIZE = 50
// Сколько карточек добавляем в DOM за один шаг прокрутки (клиентское окно).
const RENDER_STEP = 10
// Колонки обновляются по очереди, но одна и та же колонка — не чаще этого интервала.
const COLUMN_REFRESH_STEP_MS = 3_000
const MIN_COLUMN_REFRESH_INTERVAL_MS = 5_000
const ORDER_SIZE_OPTIONS = ['30x40', '40x60', '60x80']
const SYSTEM_TAG_OPTIONS = ['ATTACHMENT_CLEANUP', 'AUTO_COMPLETE']
const SYSTEM_TAG_LABELS: Record<string, string> = {
  ATTACHMENT_CLEANUP: 'Вложения удалены',
  AUTO_COMPLETE: 'Будет завершён',
}

const DEFAULT_BOARD_SETTINGS: OrdersBoardSettings = {
  selectedOrderStatusIds: [],
  columnOrder: [],
  searchQuery: '',
  selectedDeliveryManagers: [],
  selectedOnboardingManagers: [],
  selectedSketchDesigners: [],
  selectedRevisionDesigners: [],
  showNoOrderStatusColumn: true,
  disableDesignerFilterForSketch: false,
  withoutPinnedSketches: false,
  onlyUrgent: false,
  shippingDeadlineFrom: '',
  shippingDeadlineTo: '',
  selectedDeliveryTypes: [],
  selectedSizes: [],
  selectedSystemTags: [],
  selectedTagIds: [],
}

interface BoardColumn {
  id: number
  name: string
  isNoOrderStatus: boolean
}

interface ColumnState {
  items: Order[]
  query: string | null
  page: number
  total: number
  hasMore: boolean
  loading: boolean
  renderCount: number
  loaded: boolean
}

const EMPTY_COLUMN_STATE: ColumnState = {
  items: [],
  query: null,
  page: 0,
  total: 0,
  hasMore: false,
  loading: false,
  renderCount: RENDER_STEP,
  loaded: false,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function getActiveOrderSearchQuery(raw: string): string | null {
  const query = raw.trim()
  const digitCount = query.match(/\d/g)?.length ?? 0
  return digitCount >= 4 || Array.from(query).length >= 6 ? query : null
}

function parseBoardSettings(raw: unknown): OrdersBoardSettings {
  if (!isRecord(raw)) return DEFAULT_BOARD_SETTINGS

  const selectedOrderStatusIds = Array.isArray(raw.selectedOrderStatusIds)
    ? raw.selectedOrderStatusIds
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 0)
    : Array.isArray(raw.selectedCrmStatusIds)
      ? raw.selectedCrmStatusIds
          .map((value) => Number(value))
          .filter((value) => Number.isInteger(value) && value >= 0)
    : []

  const columnOrder = Array.isArray(raw.columnOrder)
    ? raw.columnOrder
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= NO_ORDER_STATUS_COLUMN_ID)
    : []

  const searchQuery = typeof raw.searchQuery === 'string' ? raw.searchQuery : ''
  const selectedDeliveryManagers = parseStringArray(raw.selectedDeliveryManagers)
  const selectedOnboardingManagers = parseStringArray(raw.selectedOnboardingManagers)
  const selectedSketchDesigners = parseStringArray(raw.selectedSketchDesigners)
  const selectedRevisionDesigners = parseStringArray(raw.selectedRevisionDesigners)
  const showNoOrderStatusColumn =
    typeof raw.showNoOrderStatusColumn === 'boolean'
      ? raw.showNoOrderStatusColumn
      : typeof raw.showNoCrmColumn === 'boolean'
        ? raw.showNoCrmColumn
        : true

  const disableDesignerFilterForSketch =
    typeof raw.disableDesignerFilterForSketch === 'boolean'
      ? raw.disableDesignerFilterForSketch
      : false
  return {
    selectedOrderStatusIds,
    columnOrder,
    searchQuery,
    selectedDeliveryManagers,
    selectedOnboardingManagers,
    selectedSketchDesigners,
    selectedRevisionDesigners,
    showNoOrderStatusColumn,
    disableDesignerFilterForSketch,
    withoutPinnedSketches: raw.withoutPinnedSketches === true,
    onlyUrgent: raw.onlyUrgent === true,
    shippingDeadlineFrom: typeof raw.shippingDeadlineFrom === 'string' ? raw.shippingDeadlineFrom : '',
    shippingDeadlineTo: typeof raw.shippingDeadlineTo === 'string' ? raw.shippingDeadlineTo : '',
    selectedDeliveryTypes: parseStringArray(raw.selectedDeliveryTypes),
    selectedSizes: parseStringArray(raw.selectedSizes).filter((size) => ORDER_SIZE_OPTIONS.includes(size)),
    selectedTagIds: parseStringArray(raw.selectedTagIds),
    selectedSystemTags: parseStringArray(raw.selectedSystemTags).filter((kind) => SYSTEM_TAG_OPTIONS.includes(kind)),
  }
}

function normalizeColumns(
  allStatusIds: number[],
  selectedIdsRaw: number[],
  columnOrderRaw: number[],
  showNoOrderStatusColumn: boolean,
): { selectedIds: number[]; columnOrder: number[] } {
  const available = new Set(allStatusIds)
  const selected = selectedIdsRaw
    .filter((id, index, arr) => available.has(id) && arr.indexOf(id) === index)
  const selectedIds = selected.length > 0 ? selected : allStatusIds
  const requiredIds = showNoOrderStatusColumn
    ? [...selectedIds, NO_ORDER_STATUS_COLUMN_ID]
    : selectedIds
  const requiredSet = new Set(requiredIds)
  const ordered = columnOrderRaw.filter(
    (id, index, arr) => requiredSet.has(id) && arr.indexOf(id) === index,
  )
  const missing = requiredIds.filter((id) => !ordered.includes(id))
  return { selectedIds, columnOrder: [...ordered, ...missing] }
}

// Настройки таймера статуса колонки: null — таймер для статуса выключен.
interface StatusTimer {
  alertAfterMinutes: number | null
}

interface OrderCardProps {
  order: Order
  isMoving: boolean
  statusTimer: StatusTimer | null
  nowTs: number
  onOpen: (id: number) => void
  onDragStart: (id: number, canMove: boolean) => void
  onDragEnd: () => void
}

const OrderCard = memo(function OrderCard({
  order,
  isMoving,
  statusTimer,
  nowTs,
  onOpen,
  onDragStart,
  onDragEnd,
}: OrderCardProps) {
  const canMoveCard = order.source === 'BLUESALES'
  const statusEnteredAt = order.orderStatusEnteredAt
  const showStatusTimer = statusTimer !== null && statusEnteredAt !== null
  const minutesInStatus = statusEnteredAt
    ? Math.max(
        Math.floor((nowTs - new Date(statusEnteredAt).getTime()) / 60000),
        0,
      )
    : 0
  const isOverdue =
    showStatusTimer &&
    statusTimer.alertAfterMinutes != null &&
    minutesInStatus >= statusTimer.alertAfterMinutes
  const sketchDesignerName = order.sketchDesigner?.name ?? '—'
  const revisionDesignerName = order.revisionDesigner?.name ?? '—'
  return (
    <Paper
      variant="outlined"
      draggable={canMoveCard}
      onDragStart={() => onDragStart(order.id, canMoveCard)}
      onDragEnd={onDragEnd}
      onClick={() => onOpen(order.id)}
      sx={{
        p: 1.2,
        borderRadius: 1.3,
        cursor: 'pointer',
        opacity: isMoving ? 0.6 : 1,
        '&:hover': { borderColor: 'primary.main', boxShadow: 1 },
      }}
    >
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
          {order.orderNumber}
        </Typography>
        {order.hasUrgentTag && (
          <Chip
            size="small"
            label="Срочно"
            sx={{ bgcolor: 'error.main', color: '#fff', fontWeight: 700 }}
          />
        )}
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1, minHeight: 20 }}>
        {order.title || 'Без названия'}
      </Typography>
      {(order.searchMatch?.messageCount || order.searchMatch?.comment) && (
        <Stack direction="row" spacing={0.75} sx={{ mb: 1 }}>
          {(order.searchMatch?.messageCount ?? 0) > 0 && (
            <Tooltip title="Количество сообщений в чате с искомой строкой поиска">
              <Chip
                size="small"
                variant="outlined"
                icon={<ChatBubbleOutlineIcon />}
                label={order.searchMatch?.messageCount}
              />
            </Tooltip>
          )}
          {order.searchMatch?.comment && (
            <Tooltip title="В комментарии к заказу есть искомая строка">
              <Chip
                size="small"
                variant="outlined"
                icon={<EditNoteIcon />}
                label={<CheckIcon sx={{ fontSize: 16, verticalAlign: 'middle' }} />}
              />
            </Tooltip>
          )}
        </Stack>
      )}
      <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
        <Tooltip title={`Художник эскиза: ${sketchDesignerName}`}>
          <Chip
            size="small"
            label={
              sketchDesignerName.length > 18
                ? `${sketchDesignerName.slice(0, 18)}...`
                : sketchDesignerName
            }
            color={order.sketchDesigner ? 'info' : 'default'}
            variant={order.sketchDesigner ? 'filled' : 'outlined'}
          />
        </Tooltip>
        <Tooltip
          title={
            order.openRevisions > 0
              ? `Открытых правок: ${order.openRevisions}`
              : 'Все правки закрыты'
          }
        >
          <Badge
            color="warning"
            badgeContent={order.openRevisions}
            invisible={order.openRevisions === 0}
            overlap="circular"
          >
            <Chip
              size="small"
              icon={<EditNoteIcon />}
              label={order.revisionCount}
              variant="outlined"
            />
          </Badge>
        </Tooltip>
      </Stack>
      <Stack direction="row" alignItems="center" spacing={0.5} sx={{ mt: 0.8 }}>
        {order.orderStatusSync ? (
          <>
            {order.orderStatusSync.state === 'pending' ? (
              <CircularProgress size={12} />
            ) : (
              <SyncAltIcon
                sx={{
                  fontSize: 13,
                  color:
                    order.orderStatusSync.state === 'failed' ? 'error.main' : 'warning.main',
                }}
              />
            )}
            <Tooltip title={order.orderStatusSync.lastError ?? ''}>
              <Typography
                variant="caption"
                color={
                  order.orderStatusSync.state === 'failed'
                    ? 'error.main'
                    : order.orderStatusSync.state === 'retrying'
                      ? 'warning.main'
                      : 'text.secondary'
                }
              >
                {order.orderStatusSync.state === 'failed'
                  ? 'Заказ недоступен в BlueSales'
                  : order.orderStatusSync.state === 'retrying'
                  ? `Повтор отправки в BlueSales (${order.orderStatusSync.attempts})`
                  : 'Отправляется в BlueSales'}
              </Typography>
            </Tooltip>
          </>
        ) : (
          <Tooltip title={`Художник правок: ${revisionDesignerName}`}>
            <Chip
              size="small"
              label={
                revisionDesignerName.length > 22
                  ? `${revisionDesignerName.slice(0, 22)}...`
                  : revisionDesignerName
              }
              color={order.revisionDesigner ? 'secondary' : 'default'}
              variant="outlined"
              sx={{
                maxWidth: '100%',
                height: 22,
                '& .MuiChip-label': { px: 1, fontSize: 12 },
              }}
            />
          </Tooltip>
        )}
      </Stack>
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        spacing={1}
        sx={{ mt: 0.4 }}
      >
        <Typography variant="caption" color="text.secondary">
          {formatLastActivity(order.lastMessageAt)}
        </Typography>
        {showStatusTimer && (
          <Tooltip
            title={`В статусе с ${formatDateTime(statusEnteredAt)}${
              statusTimer.alertAfterMinutes != null
                ? ` · порог ${formatDuration(statusTimer.alertAfterMinutes * 60)}`
                : ''
            }`}
          >
            <Stack direction="row" alignItems="center" spacing={0.3}>
              {isOverdue && (
                <LocalFireDepartmentIcon
                  sx={{ fontSize: 15, color: 'error.main' }}
                />
              )}
              <AccessTimeIcon
                sx={{
                  fontSize: 14,
                  color: isOverdue ? 'error.main' : 'text.secondary',
                }}
              />
              <Typography
                variant="caption"
                sx={{
                  color: isOverdue ? 'error.main' : 'text.secondary',
                  fontWeight: isOverdue ? 700 : 400,
                }}
              >
                {formatDurationShort(statusEnteredAt, nowTs)}
              </Typography>
            </Stack>
          </Tooltip>
        )}
      </Stack>
    </Paper>
  )
})

interface BoardColumnViewProps {
  column: BoardColumn
  state: ColumnState
  isColumnDragging: boolean
  movingOrderId: number | null
  statusTimer: StatusTimer | null
  nowTs: number
  onColumnDragStart: (id: number) => void
  onColumnDrop: (id: number) => void
  onColumnDragEnd: () => void
  onOrderDrop: (columnId: number) => void
  onOpenOrder: (id: number) => void
  onOrderDragStart: (id: number, canMove: boolean) => void
  onOrderDragEnd: () => void
  onNearBottom: (columnId: number) => void
}

const BoardColumnView = memo(function BoardColumnView({
  column,
  state,
  isColumnDragging,
  movingOrderId,
  statusTimer,
  nowTs,
  onColumnDragStart,
  onColumnDrop,
  onColumnDragEnd,
  onOrderDrop,
  onOpenOrder,
  onOrderDragStart,
  onOrderDragEnd,
  onNearBottom,
}: BoardColumnViewProps) {
  const visibleOrders =
    state.renderCount >= state.items.length
      ? state.items
      : state.items.slice(0, state.renderCount)
  const canLoadMore = state.renderCount < state.items.length || state.hasMore

  const handleScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const el = event.currentTarget
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 300) {
        onNearBottom(column.id)
      }
    },
    [column.id, onNearBottom],
  )

  return (
    <Paper
      variant="outlined"
      draggable
      onDragStart={() => onColumnDragStart(column.id)}
      onDragOver={(event: DragEvent<HTMLDivElement>) => event.preventDefault()}
      onDrop={() => onColumnDrop(column.id)}
      onDragEnd={onColumnDragEnd}
      sx={{
        width: 320,
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        borderRadius: 1.5,
        borderColor: isColumnDragging ? 'primary.main' : 'divider',
        background: '#fff',
      }}
    >
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        sx={{ px: 1.5, py: 1.2, flexShrink: 0 }}
      >
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
          {column.name}
        </Typography>
        <Chip size="small" label={state.total} />
      </Stack>
      <Divider />
      <Stack
        spacing={1}
        sx={{ p: 1, flex: 1, minHeight: 0, overflowY: 'auto' }}
        onScroll={handleScroll}
        onDragOver={(event: DragEvent<HTMLDivElement>) => event.preventDefault()}
        onDrop={() => onOrderDrop(column.id)}
      >
        {state.items.length === 0 && !state.loading && (
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ textAlign: 'center', py: 3 }}
          >
            Нет заказов
          </Typography>
        )}
        {visibleOrders.map((order) => (
          <OrderCard
            key={order.id}
            order={order}
            isMoving={movingOrderId === order.id}
            statusTimer={statusTimer}
            nowTs={nowTs}
            onOpen={onOpenOrder}
            onDragStart={onOrderDragStart}
            onDragEnd={onOrderDragEnd}
          />
        ))}
        {state.loading && (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 2 }}>
            <CircularProgress size={22} />
          </Box>
        )}
        {!state.loading && canLoadMore && (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ textAlign: 'center', py: 1 }}
          >
            Показано {visibleOrders.length} из {state.total} — прокрутите, чтобы
            загрузить ещё
          </Typography>
        )}
      </Stack>
    </Paper>
  )
})

/**
 * Тумблер «На смене» для художников: в автораспределении заказов участвуют
 * только те, у кого он включён.
 */
function ShiftSwitch() {
  const { user, setOnShift } = useAuth()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!isDesignerRole(user?.role)) return null

  const onShift = user?.onShift ?? false
  const toggle = async (next: boolean) => {
    setSaving(true)
    setError(null)
    try {
      await setOnShift(next)
    } catch (err) {
      logApiError('переключение статуса «На смене»', err)
      setError(describeApiError(err, 'Не удалось изменить статус «На смене»'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Tooltip
      title={
        error ??
        (onShift
          ? 'Вы на смене. Автоназначение зависит от ваших направлений и процента занятости'
          : 'Вы не на смене — автоматически заказы не приходят')
      }
    >
      <FormControlLabel
        control={
          <Switch
            checked={onShift}
            disabled={saving}
            onChange={(event) => void toggle(event.target.checked)}
            color={error ? 'error' : 'primary'}
          />
        }
        label="На смене"
        sx={{ flexShrink: 0, mr: 0, whiteSpace: 'nowrap' }}
      />
    </Tooltip>
  )
}

export default function OrdersPage({ country }: { country: OrderCountry }) {
  const navigate = useNavigate()
  const { user, updateFrontendSettings } = useAuth()

  const [columnData, setColumnData] = useState<Record<number, ColumnState>>({})
  const [error, setError] = useState<string | null>(null)
  const [bootError, setBootError] = useState<string | null>(null)

  const [search, setSearch] = useState('')
  const [selectedDeliveryManagers, setSelectedDeliveryManagers] = useState<string[]>([])
  const [selectedOnboardingManagers, setSelectedOnboardingManagers] = useState<string[]>([])
  const [selectedSketchDesigners, setSelectedSketchDesigners] = useState<string[]>([])
  const [selectedRevisionDesigners, setSelectedRevisionDesigners] = useState<string[]>([])
  const [disableDesignerFilterForSketch, setDisableDesignerFilterForSketch] = useState(false)
  const [withoutPinnedSketches, setWithoutPinnedSketches] = useState(false)
  const [onlyUrgent, setOnlyUrgent] = useState(false)
  const [shippingDeadlineFrom, setShippingDeadlineFrom] = useState('')
  const [shippingDeadlineTo, setShippingDeadlineTo] = useState('')
  const [selectedDeliveryTypes, setSelectedDeliveryTypes] = useState<string[]>([])
  const [selectedSizes, setSelectedSizes] = useState<string[]>([])
  const [selectedSystemTags, setSelectedSystemTags] = useState<string[]>([])
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([])
  const [tagOptions, setTagOptions] = useState<BluesalesTag[]>([])
  const [tagsLoading, setTagsLoading] = useState(false)
  const [tagsError, setTagsError] = useState<string | null>(null)
  const [peopleFilterOpen, setPeopleFilterOpen] = useState(false)
  const [sketchDesigners, setSketchDesigners] = useState<
    OrderAssigneesResponse['sketchDesigners']
  >([])
  const [revisionDesigners, setRevisionDesigners] = useState<
    OrderAssigneesResponse['revisionDesigners']
  >([])
  const [managerOptions, setManagerOptions] = useState<OrderFilterOptions>({
    deliveryManagers: [],
    onboardingManagers: [],
    deliveryTypes: [],
  })
  const [orderStatuses, setOrderStatuses] = useState<BluesalesStatusOption[]>([])
  const [statusesLoaded, setStatusesLoaded] = useState(false)
  const [selectedOrderStatusIds, setSelectedOrderStatusIds] = useState<number[]>([])
  const [showNoOrderStatusColumn, setShowNoOrderStatusColumn] = useState(true)
  const [columnOrder, setColumnOrder] = useState<number[]>([])
  const [draggingColumnId, setDraggingColumnId] = useState<number | null>(null)
  const [movingOrderId, setMovingOrderId] = useState<number | null>(null)
  const [columnsDialogOpen, setColumnsDialogOpen] = useState(false)
  const [initialized, setInitialized] = useState(false)
  // Общее «сейчас» для таймеров статуса: тикает без перезапроса заказов.
  const [nowTs, setNowTs] = useState(() => Date.now())

  // Актуальное состояние колонок для колбэков (скролл/drop), чтобы не тянуть
  // columnData в зависимости и не пересоздавать хендлеры.
  const columnDataRef = useRef<Record<number, ColumnState>>(columnData)
  useEffect(() => {
    columnDataRef.current = columnData
  }, [columnData])

  // id перетаскиваемой карточки — в ref: перетаскивание не должно ререндерить доску.
  const draggingOrderIdRef = useRef<number | null>(null)
  // Зеркало draggingColumnId для стабильного drop-хендлера колонок.
  const draggingColumnIdRef = useRef<number | null>(null)

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastColumnRefreshAtRef = useRef<Record<number, number>>({})
  const columnRequestVersionRef = useRef<Record<number, number>>({})
  const boardVersionRef = useRef(0)

  useLayoutEffect(() => {
    boardVersionRef.current += 1
    columnRequestVersionRef.current = {}
    lastColumnRefreshAtRef.current = {}
    draggingOrderIdRef.current = null
    setColumnData({})
    setError(null)
  }, [country])
  const dirtyRef = useRef(false)
  const skipSaveRef = useRef(false)

  useEffect(() => {
    let active = true
    void client
      .get<BluesalesStatusOption[]>('/orders/order-statuses')
      .then((res) => {
        if (!active) return
        setOrderStatuses(res.data)
        setStatusesLoaded(true)
      })
      .catch(() => {
        if (!active) return
        setBootError('Не удалось загрузить статусы заказов')
        setStatusesLoaded(true)
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    let active = true
    void client
      .get<OrderAssigneesResponse>('/orders/assignees')
      .then((res) => {
        if (!active) return
        setSketchDesigners(res.data.sketchDesigners)
        setRevisionDesigners(res.data.revisionDesigners)
      })
      .catch(() => {
        // Художников в фильтре просто не покажем, если запрос упал.
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    let active = true
    void client
      .get<OrderFilterOptions>('/orders/filter-options')
      .then((res) => {
        if (!active) return
        setManagerOptions(res.data)
      })
      .catch(() => {
        // Опции менеджеров необязательны — фильтр останется пустым.
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!peopleFilterOpen) return
    let active = true
    setTagsLoading(true)
    setTagsError(null)
    void client.get<BluesalesTag[]>('/orders/tags')
      .then(({ data }) => { if (active) setTagOptions(data) })
      .catch(() => { if (active) setTagsError('Не удалось загрузить теги. Откройте фильтры повторно.') })
      .finally(() => { if (active) setTagsLoading(false) })
    return () => { active = false }
  }, [peopleFilterOpen])

  const tagNameById = useMemo(() => new Map(tagOptions.map(tag => [tag.id, tag.name])), [tagOptions])
  const availableTagIds = useMemo(() => [...new Set([...tagOptions.map(tag => tag.id), ...selectedTagIds])], [tagOptions, selectedTagIds])

  // Применение настроек доски (источник истины — бэкенд).
  useEffect(() => {
    if (!statusesLoaded) return
    if (dirtyRef.current) return

    const settings = user?.frontendSettings
    const parsed = parseBoardSettings(
      isRecord(settings) ? settings.ordersBoard : undefined,
    )
    const allOrderStatusIds = orderStatuses.map((status) => status.id)
    const normalized = normalizeColumns(
      allOrderStatusIds,
      parsed.selectedOrderStatusIds,
      parsed.columnOrder,
      parsed.showNoOrderStatusColumn,
    )

    skipSaveRef.current = true
    // Поиск по номеру не восстанавливаем: он одноразовый, чтобы после
    // карточки заказа снова открывалась полная доска.
    setSelectedDeliveryManagers(parsed.selectedDeliveryManagers)
    setSelectedOnboardingManagers(parsed.selectedOnboardingManagers)
    setSelectedSketchDesigners(parsed.selectedSketchDesigners)
    setSelectedRevisionDesigners(parsed.selectedRevisionDesigners)
    setShowNoOrderStatusColumn(parsed.showNoOrderStatusColumn)
    setDisableDesignerFilterForSketch(parsed.disableDesignerFilterForSketch)
    setWithoutPinnedSketches(parsed.withoutPinnedSketches)
    setOnlyUrgent(parsed.onlyUrgent)
    setShippingDeadlineFrom(parsed.shippingDeadlineFrom)
    setShippingDeadlineTo(parsed.shippingDeadlineTo)
    setSelectedDeliveryTypes(parsed.selectedDeliveryTypes)
    setSelectedSizes(parsed.selectedSizes)
    setSelectedSystemTags(parsed.selectedSystemTags)
    setSelectedTagIds(parsed.selectedTagIds)
    setSelectedOrderStatusIds(normalized.selectedIds)
    setColumnOrder(normalized.columnOrder)
    setInitialized(true)
  }, [statusesLoaded, orderStatuses, user?.frontendSettings])

  useEffect(() => {
    if (!initialized) return
    if (skipSaveRef.current) {
      skipSaveRef.current = false
      return
    }
    dirtyRef.current = true
    updateFrontendSettings({
      ordersBoard: {
        selectedOrderStatusIds,
        columnOrder,
        searchQuery: '',
        selectedDeliveryManagers,
        selectedOnboardingManagers,
        selectedSketchDesigners,
        selectedRevisionDesigners,
        showNoOrderStatusColumn,
        disableDesignerFilterForSketch,
        withoutPinnedSketches,
        onlyUrgent,
        shippingDeadlineFrom,
        shippingDeadlineTo,
        selectedDeliveryTypes,
        selectedSizes,
        selectedSystemTags,
        selectedTagIds,
      } satisfies OrdersBoardSettings,
    })
  }, [
    initialized,
    selectedDeliveryManagers,
    selectedOnboardingManagers,
    selectedSketchDesigners,
    selectedRevisionDesigners,
    selectedOrderStatusIds,
    showNoOrderStatusColumn,
    disableDesignerFilterForSketch,
    withoutPinnedSketches,
    onlyUrgent,
    shippingDeadlineFrom,
    shippingDeadlineTo,
    selectedDeliveryTypes,
    selectedSizes,
    selectedSystemTags,
    selectedTagIds,
    columnOrder,
    updateFrontendSettings,
  ])

  const boardColumns = useMemo<BoardColumn[]>(() => {
    const byId = new Map(orderStatuses.map((status) => [status.id, status]))
    return columnOrder
      .filter(
        (id) =>
          id === NO_ORDER_STATUS_COLUMN_ID ||
          (id >= 0 && selectedOrderStatusIds.includes(id) && byId.has(id)),
      )
      .map((id) =>
        id === NO_ORDER_STATUS_COLUMN_ID
          ? { id, name: 'Без статуса заказа', isNoOrderStatus: true }
          : { id, name: byId.get(id)!.name, isNoOrderStatus: false },
      )
  }, [orderStatuses, columnOrder, selectedOrderStatusIds])

  const activeSearchQuery = useMemo(() => getActiveOrderSearchQuery(search), [search])

  const searchBoardColumns = useMemo<BoardColumn[]>(() => {
    const orderedIds = [
      ...columnOrder,
      ...orderStatuses.map((status) => status.id),
      NO_ORDER_STATUS_COLUMN_ID,
    ].filter((id, index, ids) => ids.indexOf(id) === index)
    const byId = new Map(orderStatuses.map((status) => [status.id, status]))

    return orderedIds
      .filter((id) => id === NO_ORDER_STATUS_COLUMN_ID || byId.has(id))
      .map((id) =>
        id === NO_ORDER_STATUS_COLUMN_ID
          ? { id, name: 'Без статуса заказа', isNoOrderStatus: true }
          : { id, name: byId.get(id)!.name, isNoOrderStatus: false },
      )
  }, [columnOrder, orderStatuses])

  const columnsToFetch = activeSearchQuery ? searchBoardColumns : boardColumns

  const deliveryManagerOptions = managerOptions.deliveryManagers
  const onboardingManagerOptions = managerOptions.onboardingManagers

  const sketchDesignerOptions = useMemo(() => {
    const set = new Set<string>()
    for (const designer of sketchDesigners) {
      const name = designer.name?.trim()
      if (name) set.add(name)
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ru'))
  }, [sketchDesigners])

  const revisionDesignerOptions = useMemo(() => {
    const set = new Set<string>()
    for (const designer of revisionDesigners) {
      const name = designer.name?.trim()
      if (name) set.add(name)
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ru'))
  }, [revisionDesigners])

  const activeFilterCount = useMemo(
    () =>
      selectedDeliveryManagers.length +
      selectedOnboardingManagers.length +
      selectedSketchDesigners.length +
      selectedRevisionDesigners.length +
      Number(withoutPinnedSketches) +
      Number(onlyUrgent) +
      Number(Boolean(shippingDeadlineFrom || shippingDeadlineTo)) +
      selectedDeliveryTypes.length +
      selectedSizes.length + selectedSystemTags.length + selectedTagIds.length,
    [
      selectedDeliveryManagers,
      selectedOnboardingManagers,
      selectedSketchDesigners,
      selectedRevisionDesigners,
      withoutPinnedSketches,
      onlyUrgent,
      shippingDeadlineFrom,
      shippingDeadlineTo,
      selectedDeliveryTypes,
      selectedSizes,
      selectedSystemTags,
      selectedTagIds,
    ],
  )

  const orderStatusNameById = useMemo(() => {
    const map = new Map<number, string>()
    orderStatuses.forEach((status) => map.set(status.id, status.name))
    return map
  }, [orderStatuses])

  const statusTimerById = useMemo(() => {
    const map = new Map<number, StatusTimer>()
    orderStatuses.forEach((status) => {
      if (status.showTimeInStatus) {
        map.set(status.id, { alertAfterMinutes: status.alertAfterMinutes })
      }
    })
    return map
  }, [orderStatuses])

  const hasStatusTimers = statusTimerById.size > 0

  // Тикаем раз в полминуты: точности «минут» на карточке достаточно.
  useEffect(() => {
    if (!hasStatusTimers) return
    setNowTs(Date.now())
    const timer = window.setInterval(() => setNowTs(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [hasStatusTimers])

  const buildFilterParams = useCallback((): Record<string, unknown> => {
    const params: Record<string, unknown> = { country }
    if (activeSearchQuery) params.q = activeSearchQuery
    if (selectedDeliveryManagers.length) params.deliveryManagers = selectedDeliveryManagers
    if (selectedOnboardingManagers.length)
      params.onboardingManagers = selectedOnboardingManagers
    if (selectedSketchDesigners.length) params.sketchDesigners = selectedSketchDesigners
    if (selectedRevisionDesigners.length)
      params.revisionDesigners = selectedRevisionDesigners
    if (withoutPinnedSketches) params.withoutPinnedSketches = true
    if (onlyUrgent) params.onlyUrgent = true
    if (shippingDeadlineFrom) params.shippingDeadlineFrom = shippingDeadlineFrom
    if (shippingDeadlineTo) params.shippingDeadlineTo = shippingDeadlineTo
    if (selectedDeliveryTypes.length) params.deliveryTypes = selectedDeliveryTypes
    if (selectedSizes.length) params.sizes = selectedSizes
    if (selectedSystemTags.length) params.systemTags = selectedSystemTags
    if (selectedTagIds.length) params.tagIds = selectedTagIds
    return params
  }, [
    country,
    activeSearchQuery,
    selectedDeliveryManagers,
    selectedOnboardingManagers,
    selectedSketchDesigners,
    selectedRevisionDesigners,
    withoutPinnedSketches,
    onlyUrgent,
    shippingDeadlineFrom,
    shippingDeadlineTo,
    selectedDeliveryTypes,
    selectedSizes,
    selectedSystemTags,
    selectedTagIds,
  ])

  const fetchColumnPage = useCallback(
    async (columnId: number, page: number, replace: boolean, preserveDepth = false) => {
      const boardVersion = boardVersionRef.current
      const requestVersion = (columnRequestVersionRef.current[columnId] ?? 0) + 1
      columnRequestVersionRef.current[columnId] = requestVersion
      const isCurrentRequest = () =>
        boardVersionRef.current === boardVersion &&
        columnRequestVersionRef.current[columnId] === requestVersion
      // Автообновление должно сохранить уже загруженную глубину колонки.
      const pageCount = replace && preserveDepth
        ? Math.max(1, columnDataRef.current[columnId]?.page ?? 1)
        : 1
      if (replace && page === 1) {
        lastColumnRefreshAtRef.current[columnId] = Date.now()
      }
      setColumnData((prev) => ({
        ...prev,
        [columnId]: { ...(prev[columnId] ?? EMPTY_COLUMN_STATE), loading: true },
      }))

      const params = buildFilterParams()
      const requestQuery = typeof params.q === 'string' ? params.q : null
      params.page = page
      params.limit = PAGE_SIZE
      if (columnId === NO_ORDER_STATUS_COLUMN_ID) params.noStatus = 'true'
      else params.orderStatusId = columnId

      // Для колонки «Готовим эскиз» просим бэкенд игнорировать фильтр по
      // художникам, если это включено в настройках доски.
      if (
        disableDesignerFilterForSketch &&
        isSketchStatusName(orderStatusNameById.get(columnId))
      ) {
        params.ignoreDesigners = 'true'
      }

      try {
        const responses = await Promise.all(
          Array.from({ length: pageCount }, (_, index) =>
            client.get<OrdersColumnResponse>('/orders', {
              params: { ...params, page: replace ? index + 1 : page },
            }),
          ),
        )
        const data = responses[responses.length - 1].data
        setColumnData((prev) => {
          if (!isCurrentRequest()) return prev
          const existing = prev[columnId]
          const items = replace
            ? responses.flatMap((response) => response.data.items)
            : [...(existing?.items ?? []), ...data.items]
          const desiredRenderCount = preserveDepth
            ? existing?.renderCount ?? RENDER_STEP
            : replace
              ? RENDER_STEP
              : (existing?.renderCount ?? 0) + RENDER_STEP
          const renderCount = items.length === 0
            ? 0
            : Math.min(Math.max(desiredRenderCount, RENDER_STEP), items.length)
          return {
            ...prev,
            [columnId]: {
              items,
              query: requestQuery,
              page: data.page,
              total: data.total,
              hasMore: data.hasMore,
              loading: false,
              renderCount,
              loaded: true,
            },
          }
        })
      } catch (err) {
        if (!isCurrentRequest()) return
        logApiError('загрузка колонки заказов', err)
        setColumnData((prev) => {
          if (!isCurrentRequest()) return prev
          const existing = prev[columnId] ?? EMPTY_COLUMN_STATE
          return {
            ...prev,
            [columnId]: {
              ...existing,
              ...(replace && !preserveDepth
                ? {
                    items: [],
                    query: requestQuery,
                    page: 0,
                    total: 0,
                    hasMore: false,
                    renderCount: RENDER_STEP,
                  }
                : {}),
              loading: false,
              loaded: true,
            },
          }
        })
        setError(describeApiError(err, 'Не удалось загрузить заказы'))
      }
    },
    [buildFilterParams, disableDesignerFilterForSketch, orderStatusNameById],
  )

  const reloadAll = useCallback(() => {
    columnsToFetch.forEach((column) => {
      void fetchColumnPage(column.id, 1, true)
    })
  }, [columnsToFetch, fetchColumnPage])

  useEffect(() => {
    if (!initialized) return
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(reloadAll, 300)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [initialized, reloadAll])

  useEffect(() => {
    if (!initialized || (search.length > 0 && !activeSearchQuery) || columnsToFetch.length === 0) return

    let cancelled = false
    let timer: number | undefined
    let nextColumnIndex = 0
    const refreshMultiplier = activeSearchQuery ? 2 : 1
    const refreshStep = COLUMN_REFRESH_STEP_MS * refreshMultiplier

    const scheduleNext = (delay: number) => {
      timer = window.setTimeout(() => void refreshNext(), delay)
    }

    const refreshNext = async () => {
      if (cancelled) return

      const column = columnsToFetch[nextColumnIndex]
      const state = columnDataRef.current[column.id]
      const lastRefreshAt = lastColumnRefreshAtRef.current[column.id] ?? 0
      const remainingCooldown =
        MIN_COLUMN_REFRESH_INTERVAL_MS * refreshMultiplier * Math.max(1, state?.page ?? 1) -
        (Date.now() - lastRefreshAt)

      if (remainingCooldown > 0) {
        scheduleNext(remainingCooldown)
        return
      }

      if (state?.loading) {
        scheduleNext(refreshStep)
        return
      }

      nextColumnIndex = (nextColumnIndex + 1) % columnsToFetch.length
      await fetchColumnPage(column.id, 1, true, true)

      if (!cancelled) scheduleNext(refreshStep)
    }

    scheduleNext(refreshStep)

    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [activeSearchQuery, columnsToFetch, fetchColumnPage, initialized, search])

  const pendingSyncOrderIds = useMemo(
    () =>
      Array.from(
        new Set(
          Object.values(columnData)
            .flatMap((state) => state.items)
            .filter(
              (order) =>
                order.orderStatusSync && order.orderStatusSync.state !== 'failed',
            )
            .map((order) => order.id),
        ),
      ),
    [columnData],
  )

  useEffect(() => {
    if (pendingSyncOrderIds.length === 0) return
    let cancelled = false
    let timer: number | undefined
    const poll = async () => {
      try {
        const { data } = await client.get<OrderStatusSyncResponse[]>('/orders/status-sync', {
          params: { ids: pendingSyncOrderIds.join(',') },
        })
        if (cancelled) return
        const byId = new Map(data.map((item) => [item.orderId, item.orderStatusSync]))
        setColumnData((prev) =>
          Object.fromEntries(
            Object.entries(prev).map(([columnId, state]) => [
              columnId,
              {
                ...state,
                items: state.items.map((order) =>
                  byId.has(order.id)
                    ? { ...order, orderStatusSync: byId.get(order.id) ?? null }
                    : order,
                ),
              },
            ]),
          ),
        )
      } catch (err) {
        // Очередь durable; временная ошибка polling не должна менять карточки,
        // но в консоли она должна остаться — иначе синк «молча не едет».
        logApiError('опрос статуса синхронизации заказов', err)
      }
      if (!cancelled) timer = window.setTimeout(poll, 2000)
    }
    timer = window.setTimeout(poll, 2000)
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [pendingSyncOrderIds])

  const handleColumnNearBottom = useCallback(
    (columnId: number) => {
      const state = columnDataRef.current[columnId]
      if (!state || state.loading) return
      if (state.renderCount < state.items.length) {
        setColumnData((prev) => {
          const current = prev[columnId]
          if (!current) return prev
          return {
            ...prev,
            [columnId]: {
              ...current,
              renderCount: Math.min(current.renderCount + RENDER_STEP, current.items.length),
            },
          }
        })
        return
      }
      if (state.hasMore) {
        void fetchColumnPage(columnId, state.page + 1, false)
      }
    },
    [fetchColumnPage],
  )

  const moveOrderToColumn = useCallback(
    async (orderId: number, targetColumnId: number) => {
      if (targetColumnId === NO_ORDER_STATUS_COLUMN_ID) return

      // Ищем исходную колонку и заказ в текущем состоянии.
      let sourceColumnId: number | null = null
      let sourceOrder: Order | null = null
      for (const [colId, state] of Object.entries(columnDataRef.current)) {
        const found = state.items.find((o) => o.id === orderId)
        if (found) {
          sourceColumnId = Number(colId)
          sourceOrder = found
          break
        }
      }
      if (sourceColumnId === null || sourceOrder === null) return
      if (sourceColumnId === targetColumnId) return

      const nextStatus = orderStatusNameById.get(targetColumnId) ?? null
      const movedOrder: Order = {
        ...sourceOrder,
        orderStatusId: targetColumnId,
        orderStatus: nextStatus,
      }
      const fromColumnId = sourceColumnId
      const originalOrder = sourceOrder
      const boardVersion = boardVersionRef.current

      setMovingOrderId(orderId)
      // Оптимистично переносим карточку между колонками.
      setColumnData((prev) => {
        const next = { ...prev }
        const from = prev[fromColumnId]
        if (from) {
          next[fromColumnId] = {
            ...from,
            items: from.items.filter((o) => o.id !== orderId),
            total: Math.max(from.total - 1, 0),
            renderCount: Math.max(from.renderCount - 1, RENDER_STEP),
          }
        }
        const to = prev[targetColumnId] ?? EMPTY_COLUMN_STATE
        next[targetColumnId] = {
          ...to,
          items: [movedOrder, ...to.items.filter((o) => o.id !== orderId)],
          total: to.total + 1,
          renderCount: Math.max(to.renderCount, RENDER_STEP),
        }
        return next
      })

      try {
        const { data } = await client.patch<Order>(`/orders/${orderId}/order-status`, {
          statusId: targetColumnId,
        })
        setColumnData((prev) => {
          if (boardVersionRef.current !== boardVersion) return prev
          const to = prev[targetColumnId]
          if (!to) return prev
          return {
            ...prev,
            [targetColumnId]: {
              ...to,
              items: to.items.map((o) => (o.id === orderId ? data : o)),
            },
          }
        })
      } catch (err) {
        logApiError('перемещение заказа между статусами', err)
        if (boardVersionRef.current !== boardVersion) return
        // Откат: возвращаем заказ в исходную колонку.
        setColumnData((prev) => {
          if (boardVersionRef.current !== boardVersion) return prev
          const next = { ...prev }
          const to = prev[targetColumnId]
          if (to) {
            next[targetColumnId] = {
              ...to,
              items: to.items.filter((o) => o.id !== orderId),
              total: Math.max(to.total - 1, 0),
            }
          }
          const from = prev[fromColumnId] ?? EMPTY_COLUMN_STATE
          next[fromColumnId] = {
            ...from,
            items: [originalOrder, ...from.items.filter((o) => o.id !== orderId)],
            total: from.total + 1,
          }
          return next
        })
        setError(
          describeApiError(
            err,
            'Не удалось переместить заказ. Для ручных заказов статус в BlueSales не меняется.',
          ),
        )
      } finally {
        setMovingOrderId(null)
      }
    },
    [orderStatusNameById],
  )

  const handleOpenOrder = useCallback((id: number) => navigate(`/orders/${id}`), [navigate])

  const handleOrderDragStart = useCallback((id: number, canMove: boolean) => {
    draggingOrderIdRef.current = canMove ? id : null
  }, [])

  const handleOrderDragEnd = useCallback(() => {
    draggingOrderIdRef.current = null
  }, [])

  const handleOrderDrop = useCallback(
    (columnId: number) => {
      const orderId = draggingOrderIdRef.current
      if (orderId != null) {
        void moveOrderToColumn(orderId, columnId)
      }
    },
    [moveOrderToColumn],
  )

  const handleColumnDragStart = useCallback((id: number) => {
    draggingColumnIdRef.current = id
    setDraggingColumnId(id)
  }, [])

  const handleColumnDragEnd = useCallback(() => {
    draggingColumnIdRef.current = null
    setDraggingColumnId(null)
  }, [])

  const handleColumnDrop = useCallback((targetColumnId: number) => {
    const draggedId = draggingColumnIdRef.current
    if (draggedId == null || draggedId === targetColumnId) return
    setColumnOrder((prev) => {
      const withoutDragged = prev.filter((id) => id !== draggedId)
      const targetIndex = withoutDragged.indexOf(targetColumnId)
      if (targetIndex < 0) return prev
      const next = [...withoutDragged]
      next.splice(targetIndex, 0, draggedId)
      return next
    })
  }, [])

  const toggleOrderStatus = (statusId: number) => {
    setSelectedOrderStatusIds((prev) => {
      const exists = prev.includes(statusId)
      if (exists) {
        const next = prev.filter((id) => id !== statusId)
        setColumnOrder((currentOrder) => currentOrder.filter((id) => id !== statusId))
        return next
      }
      setColumnOrder((currentOrder) =>
        currentOrder.includes(statusId) ? currentOrder : [...currentOrder, statusId],
      )
      return [...prev, statusId]
    })
  }

  const toggleNoOrderStatusColumn = (checked: boolean) => {
    setShowNoOrderStatusColumn(checked)
    setColumnOrder((prev) => {
      if (checked) {
        return prev.includes(NO_ORDER_STATUS_COLUMN_ID)
          ? prev
          : [...prev, NO_ORDER_STATUS_COLUMN_ID]
      }
      return prev.filter((id) => id !== NO_ORDER_STATUS_COLUMN_ID)
    })
  }

  const searchResultsReady = activeSearchQuery !== null && searchBoardColumns.every(
    (column) => columnData[column.id]?.query === activeSearchQuery,
  )

  const visibleBoardColumns = useMemo(() => {
    if (!activeSearchQuery) return boardColumns
    if (!searchResultsReady) return []

    return searchBoardColumns.filter((column) => {
      const state = columnData[column.id]
      return state?.query === activeSearchQuery && state.total > 0
    })
  }, [activeSearchQuery, boardColumns, columnData, searchBoardColumns, searchResultsReady])

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
      }}
    >
      <Stack
        direction={{ xs: 'column', md: 'row' }}
        spacing={{ xs: 1, md: 2 }}
        alignItems={{ xs: 'stretch', md: 'center' }}
        sx={{ mb: 2, minWidth: 0 }}
      >
        <ShiftSwitch />
        <TextField
          placeholder="Номер от 4 цифр или текст от 6 символов"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          size="small"
          fullWidth
          sx={{ minWidth: 0 }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <SearchIcon fontSize="small" />
              </InputAdornment>
            ),
          }}
        />
        <Button
          variant="outlined"
          startIcon={<ViewWeekIcon />}
          onClick={() => setColumnsDialogOpen(true)}
          sx={{ whiteSpace: 'nowrap', flexShrink: 0, width: { xs: '100%', md: 'auto' } }}
        >
          Колонки статусов
        </Button>
        <Badge
          color="primary"
          badgeContent={activeFilterCount}
          overlap="rectangular"
          sx={{ width: { xs: '100%', md: 'auto' } }}
        >
          <Button
            variant="outlined"
            startIcon={<PeopleAltIcon />}
            onClick={() => setPeopleFilterOpen(true)}
            sx={{ whiteSpace: 'nowrap', width: { xs: '100%', md: 'auto' } }}
          >
            Фильтры
          </Button>
        </Badge>
      </Stack>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}

      {bootError && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {bootError}
        </Alert>
      )}

      <Paper
        variant="outlined"
        sx={{
          p: 1.5,
          borderRadius: 1.5,
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflowX: 'auto',
          overflowY: 'hidden',
          bgcolor: '#f7f9fc',
        }}
      >
        {!initialized ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
            <CircularProgress />
          </Box>
        ) : boardColumns.length === 0 ? (
          <Box sx={{ textAlign: 'center', py: 8 }}>
            <Typography color="text.secondary" sx={{ mb: 1 }}>
              Выберите хотя бы одну колонку для отображения доски.
            </Typography>
            <Button variant="outlined" onClick={() => setColumnsDialogOpen(true)}>
              Настроить колонки
            </Button>
          </Box>
        ) : activeSearchQuery && !searchResultsReady ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
            <CircularProgress />
          </Box>
        ) : activeSearchQuery && visibleBoardColumns.length === 0 ? (
          <Box sx={{ textAlign: 'center', py: 8 }}>
            <Typography color="text.secondary">Ничего не найдено</Typography>
          </Box>
        ) : (
          <Stack
            direction="row"
            spacing={1.5}
            alignItems="stretch"
            sx={{ flex: 1, minHeight: 0 }}
          >
            {visibleBoardColumns.map((column) => {
              const statusTimer = statusTimerById.get(column.id) ?? null
              return (
                <BoardColumnView
                  key={column.id}
                  column={column}
                  state={columnData[column.id] ?? EMPTY_COLUMN_STATE}
                  isColumnDragging={draggingColumnId === column.id}
                  movingOrderId={movingOrderId}
                  statusTimer={statusTimer}
                  // Колонки без таймера не перерисовываются на каждый тик.
                  nowTs={statusTimer ? nowTs : 0}
                  onColumnDragStart={handleColumnDragStart}
                  onColumnDrop={handleColumnDrop}
                  onColumnDragEnd={handleColumnDragEnd}
                  onOrderDrop={handleOrderDrop}
                  onOpenOrder={handleOpenOrder}
                  onOrderDragStart={handleOrderDragStart}
                  onOrderDragEnd={handleOrderDragEnd}
                  onNearBottom={handleColumnNearBottom}
                />
              )
            })}
          </Stack>
        )}
      </Paper>

      <Dialog
        open={peopleFilterOpen}
        onClose={() => setPeopleFilterOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>Фильтры</DialogTitle>
        <DialogContent dividers>
          <DialogContentText sx={{ mb: 2 }}>
            Заказы можно отфильтровать по менеджерам, художникам, наличию
            закреплённых эскизов, тегам клиентов, системным меткам, размеру картины, типу доставки и дедлайну отправки. Пустой фильтр — без ограничения.
          </DialogContentText>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Autocomplete
              multiple
              disableCloseOnSelect
              size="small"
              options={deliveryManagerOptions}
              value={selectedDeliveryManagers}
              onChange={(_, values) => setSelectedDeliveryManagers(values)}
              noOptionsText="Нет менеджеров"
              renderInput={(params) => (
                <TextField {...params} label="Менеджер ведения" placeholder="Все" />
              )}
            />
            <Autocomplete
              multiple
              disableCloseOnSelect
              size="small"
              options={onboardingManagerOptions}
              value={selectedOnboardingManagers}
              onChange={(_, values) => setSelectedOnboardingManagers(values)}
              noOptionsText="Нет менеджеров"
              renderInput={(params) => (
                <TextField {...params} label="Менеджер оформления" placeholder="Все" />
              )}
            />
            <Autocomplete
              multiple
              disableCloseOnSelect
              size="small"
              options={sketchDesignerOptions}
              value={selectedSketchDesigners}
              onChange={(_, values) => setSelectedSketchDesigners(values)}
              noOptionsText="Нет художников"
              renderInput={(params) => (
                <TextField {...params} label="Художник эскиза" placeholder="Все" />
              )}
            />
            <Autocomplete
              multiple
              disableCloseOnSelect
              size="small"
              options={revisionDesignerOptions}
              value={selectedRevisionDesigners}
              onChange={(_, values) => setSelectedRevisionDesigners(values)}
              noOptionsText="Нет художников"
              renderInput={(params) => (
                <TextField {...params} label="Художник правок" placeholder="Все" />
              )}
            />
            <Divider />
            <Autocomplete
              multiple
              disableCloseOnSelect
              size="small"
              options={ORDER_SIZE_OPTIONS}
              getOptionLabel={(size) => `${size.replace('x', '×')} см`}
              value={selectedSizes}
              onChange={(_, values) => setSelectedSizes(values)}
              renderInput={(params) => (
                <TextField {...params} label="Размер картины" placeholder="Все" helperText="Любой из выбранных размеров" />
              )}
            />
            <Autocomplete
              multiple
              disableCloseOnSelect
              size="small"
              options={availableTagIds}
              getOptionLabel={(id) => tagNameById.get(id) ?? `Тег #${id}`}
              value={selectedTagIds}
              onChange={(_, values) => setSelectedTagIds(values)}
              loading={tagsLoading}
              loadingText="Загрузка тегов…"
              noOptionsText="Теги не найдены"
              renderInput={(params) => (
                <TextField {...params} label="Теги клиентов" placeholder="Все"
                  error={Boolean(tagsError)} helperText={tagsError ?? 'Любой из выбранных тегов, например ИСПАНИЯ'} />
              )}
            />
            <Autocomplete
              multiple
              disableCloseOnSelect
              size="small"
              options={SYSTEM_TAG_OPTIONS}
              getOptionLabel={(kind) => SYSTEM_TAG_LABELS[kind] ?? kind}
              value={selectedSystemTags}
              onChange={(_, values) => setSelectedSystemTags(values)}
              renderInput={(params) => (
                <TextField {...params} label="Системная метка" placeholder="Все" helperText="Любая из выбранных меток" />
              )}
            />
            <Autocomplete
              multiple
              disableCloseOnSelect
              size="small"
              options={managerOptions.deliveryTypes ?? []}
              value={selectedDeliveryTypes}
              onChange={(_, values) => setSelectedDeliveryTypes(values)}
              noOptionsText="Нет типов доставки"
              renderInput={(params) => (
                <TextField {...params} label="Тип доставки" placeholder="Все" />
              )}
            />
            <Typography variant="body2">Дедлайн отправки</Typography>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField
                type="date"
                label="От"
                size="small"
                fullWidth
                value={shippingDeadlineFrom}
                onChange={(e) => setShippingDeadlineFrom(e.target.value)}
                InputLabelProps={{ shrink: true }}
                inputProps={{ max: shippingDeadlineTo || undefined, 'aria-label': 'Дедлайн отправки от' }}
              />
              <TextField
                type="date"
                label="До"
                size="small"
                fullWidth
                value={shippingDeadlineTo}
                onChange={(e) => setShippingDeadlineTo(e.target.value)}
                InputLabelProps={{ shrink: true }}
                inputProps={{ min: shippingDeadlineFrom || undefined, 'aria-label': 'Дедлайн отправки до' }}
                error={Boolean(shippingDeadlineFrom && shippingDeadlineTo && shippingDeadlineFrom > shippingDeadlineTo)}
                helperText={shippingDeadlineFrom && shippingDeadlineTo && shippingDeadlineFrom > shippingDeadlineTo ? 'Дата «До» должна быть не раньше даты «От»' : undefined}
              />
            </Stack>
            <FormControlLabel
              control={
                <Checkbox
                  checked={onlyUrgent}
                  onChange={(e) => setOnlyUrgent(e.target.checked)}
                />
              }
              label="Только заказы с тегом «Срочно»"
            />
            <FormControlLabel
              control={
                <Checkbox
                  checked={withoutPinnedSketches}
                  onChange={(e) => setWithoutPinnedSketches(e.target.checked)}
                />
              }
              label="Только заказы без закреплённого эскиза"
            />
            <FormControlLabel
              control={
                <Checkbox
                  checked={disableDesignerFilterForSketch}
                  onChange={(e) => setDisableDesignerFilterForSketch(e.target.checked)}
                />
              }
              label={
                <Box>
                  <Typography variant="body2">
                    Не фильтровать по художникам в колонке «{SKETCH_STATUS_NAME}»
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    В этой колонке заказы будут показаны независимо от выбранных
                    художников.
                  </Typography>
                </Box>
              }
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button
            color="inherit"
            disabled={activeFilterCount === 0}
            onClick={() => {
              setSelectedDeliveryManagers([])
              setSelectedOnboardingManagers([])
              setSelectedSketchDesigners([])
              setSelectedRevisionDesigners([])
              setWithoutPinnedSketches(false)
              setOnlyUrgent(false)
              setShippingDeadlineFrom('')
              setShippingDeadlineTo('')
              setSelectedDeliveryTypes([])
              setSelectedSizes([])
              setSelectedSystemTags([])
              setSelectedTagIds([])
            }}
          >
            Сбросить
          </Button>
          <Button variant="contained" onClick={() => setPeopleFilterOpen(false)}>
            Готово
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={columnsDialogOpen}
        onClose={() => setColumnsDialogOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>Колонки по статусам заказа</DialogTitle>
        <DialogContent dividers>
          <DialogContentText sx={{ mb: 2 }}>
            Выберите статусы заказа, которые должны быть колонками. Порядок меняется
            перетаскиванием колонок на доске.
          </DialogContentText>
          <Stack direction="row" spacing={1} sx={{ mb: 2 }}>
            <Button
              size="small"
              onClick={() => {
                const allIds = orderStatuses.map((status) => status.id)
                setSelectedOrderStatusIds(allIds)
                setShowNoOrderStatusColumn(true)
                setColumnOrder([...allIds, NO_ORDER_STATUS_COLUMN_ID])
              }}
            >
              Выбрать все
            </Button>
            <Button
              size="small"
              onClick={() => {
                setSelectedOrderStatusIds([])
                setShowNoOrderStatusColumn(false)
                setColumnOrder([])
              }}
            >
              Снять все
            </Button>
          </Stack>

          <List sx={{ py: 0 }}>
            <ListItemButton
              sx={{ borderRadius: 1 }}
              onClick={() => toggleNoOrderStatusColumn(!showNoOrderStatusColumn)}
            >
              <FormControlLabel
                control={<Checkbox checked={showNoOrderStatusColumn} />}
                onClick={(event) => event.preventDefault()}
                label={<ListItemText primary="Без статуса заказа" />}
              />
            </ListItemButton>
            {orderStatuses.map((status) => {
              const checked = selectedOrderStatusIds.includes(status.id)
              return (
                <ListItemButton
                  key={status.id}
                  onClick={() => toggleOrderStatus(status.id)}
                  sx={{ borderRadius: 1 }}
                >
                  <FormControlLabel
                    control={<Checkbox checked={checked} />}
                    onClick={(event) => event.preventDefault()}
                    label={<ListItemText primary={status.name} />}
                  />
                </ListItemButton>
              )
            })}
          </List>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setColumnsDialogOpen(false)}>Закрыть</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
