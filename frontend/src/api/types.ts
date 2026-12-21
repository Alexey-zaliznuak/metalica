export type OrderCountry = 'ru' | 'es'

export type UserRole =
  | 'SKETCH_DESIGNER'
  | 'REVISION_DESIGNER'
  | 'MANAGER'
  | 'PRODUCTION'
  | 'ADMIN'
  | string
export type UserScope =
  | 'ORDERS_CHANGE_RESPONSIBLE'
  | 'METRICS_VIEW'
  | 'API_METRICS_VIEW'
  | 'WORKLOAD_VIEW'
  | 'ARTIST_SHIFTS_MANAGE'
  | string

// Направление работ по заказу: определяет круг автораспределения заказов.
export type OrderDirection = 'PHOTO_RETOUCH' | 'NEURO_ART' | 'DIGITAL'

export interface User {
  id: number
  name: string
  username: string
  role: UserRole
  scopes: UserScope[]
  directions: OrderDirection[]
  onShift: boolean
  frontendSettings?: Record<string, unknown> | null
}

export interface AdminUser {
  id: number
  username: string
  name: string
  role: UserRole
  scopes: UserScope[]
  directions: OrderDirection[]
  onShift: boolean
  onShiftAt: string | null
  assignmentPercent: number
  createdAt: string
}

export interface CreateUserPayload {
  username: string
  name: string
  password: string
  role: UserRole
  scopes?: UserScope[]
  directions?: OrderDirection[]
  assignmentPercent?: number
}

export interface UpdateUserPayload {
  username?: string
  name?: string
  password?: string
  role?: UserRole
  scopes?: UserScope[]
  directions?: OrderDirection[]
  assignmentPercent?: number
}

export interface UpdateOrderPayload {
  productionTextSize?: '30x40' | '40x60' | '60x80'
  pinSketchMessageId?: number
  unpinSketchMessageId?: number
  printPhotoKeys?: string[]
  printInscriptionKeys?: string[]
  removePrintPhotoIds?: number[]
  orderNumber?: string
  title?: string
  note?: string | null
  dialogLink?: string | null
  sketchDesignerId?: number | null
  revisionDesignerId?: number | null
  sketchStartedAt?: string | null
  sketchReadyAt?: string | null
}

export type OrderSource = 'MANUAL' | 'BLUESALES'

export interface BluesalesStatusOption {
  id: number
  name: string
  sortOrder: number
  showTimeInStatus: boolean
  alertAfterMinutes: number | null
  closesSketch: boolean
  assignSketchDesigner: boolean
  assignRevisionDesigner: boolean
}

export interface OrderStatusSettingsPayload {
  showTimeInStatus: boolean
  alertAfterMinutes: number | null
  closesSketch: boolean
  assignSketchDesigner: boolean
  assignRevisionDesigner: boolean
}

export interface BluesalesTag {
  id: string
  name: string
  color: string | null
}

export interface OrderLead {
  id: number
  bsCustomerId: number | null
  payments: string
  name: string | null
  fullName: string | null
  vkDialogUrl: string | null
  vkUserId: string | null
  crmStatus: string | null
  tags: BluesalesTag[]
  lastSyncedAt: string | null
}

export interface BluesalesOrderInfo {
  bsOrderId: number
  bsNumber: string | null
  orderStatus: string | null
  orderStatusId: number | null
  crmStatus: string | null
  crmStatusId: number | null
  totalSum: number | null
  bsCreatedAt: string | null
  lastSyncedAt: string | null
  deliveryService?: string | null
  deliveryType?: string | null
  comment?: string | null
  urgency?: string | null
  shippingDeadline?: string | null
}

export interface OrderAssignee {
  id: number
  name: string
  username: string
  role: UserRole
}

export interface OrderAssigneesResponse {
  managers: OrderAssignee[]
  sketchDesigners: OrderAssignee[]
  revisionDesigners: OrderAssignee[]
}

export interface OrderArticle {
  article: string | null
  name: string | null
  quantity: number | null
  size?: string | null
  comment?: string | null
}

export interface PinnedSketch {
  messageId: number
  createdAt: string
  photoCount: number
}

export interface Order {
  metavista?: {
    externalId: string; paymentStatus: string | null; totalEur: number | null;
    exchangeRate: number | null; rateSource: string | null; exportState: string;
    lastError: string | null; deletedAt: string | null;
    snapshot: { pricing: { total: number }; sourceAmounts?: { total: number; shipping: number; paidAmount: number | null }; customer: { firstName: string; lastName: string; email: string; phone: string | null };
      delivery: { country: string; city: string; zip: string; address: string };
      items: { id: number; name: string; spec: string | null; qty: number; files: { id: string; slot: string }[] }[] } | null;
    files: { id: number; slot: string; itemId: number; fileId: string; filename: string; url: string }[];
  } | null
  systemTags?: { id: number; kind: string; name: string; markedAt: string; completedAt: string | null; scheduledAt: string | null; actionEnabled: boolean }[]
  id: number
  pinnedSketches?: PinnedSketch[]
  printPhotos?: Attachment[]
  printInscriptions?: Attachment[]
  orderNumber: string
  title: string | null
  note: string | null
  source: OrderSource
  dialogLink?: string | null
  orderStatusId: number | null
  orderStatus: string | null
  orderStatusEnteredAt: string | null
  orderStatusSync: {
    state: 'pending' | 'retrying' | 'failed'
    attempts: number
    lastError: string | null
  } | null
  hasUrgentTag?: boolean
  crmStatusId?: number | null
  crmStatus?: string | null
  revisionCount: number
  openRevisions: number
  lastMessageAt: string | null
  searchMatch?: {
    messageCount: number
    comment: boolean
  } | null
  createdAt: string
  sketchStartedAt: string | null
  sketchReadyAt: string | null
  deliveryManagerName?: string | null
  onboardingManagerName?: string | null
  sketchDesigner?: OrderAssignee | null
  revisionDesigner?: OrderAssignee | null
  lead?: OrderLead | null
  bluesalesInfo?: BluesalesOrderInfo | null
  articles?: OrderArticle[]
}

export interface OrderStatusSyncResponse {
  orderId: number
  orderStatusSync: Order['orderStatusSync']
}

export interface OrdersBoardSettings {
  selectedOrderStatusIds: number[]
  columnOrder: number[]
  searchQuery: string
  selectedDeliveryManagers: string[]
  selectedOnboardingManagers: string[]
  selectedSketchDesigners: string[]
  selectedRevisionDesigners: string[]
  showNoOrderStatusColumn: boolean
  disableDesignerFilterForSketch: boolean
  withoutPinnedSketches: boolean
  onlyUrgent: boolean
  shippingDeadlineFrom: string
  shippingDeadlineTo: string
  selectedDeliveryTypes: string[]
  selectedSizes: string[]
  selectedSystemTags: string[]
  selectedTagIds: string[]
}

export interface OrdersColumnResponse {
  items: Order[]
  total: number
  page: number
  limit: number
  hasMore: boolean
}

export interface OrderFilterOptions {
  deliveryTypes: string[]
  deliveryManagers: string[]
  onboardingManagers: string[]
}

export interface PaginatedResponse<T> {
  items: T[]
  total: number
  page: number
  limit: number
  totalPages: number
}

export interface MessagesPage<T> {
  items: T[]
  nextCursor: number | null
  hasMore: boolean
}

export type MessageKind = 'NORMAL' | 'REVISION_REQUEST' | 'REVISION_ANSWER'

export type PhotoSize = '30x40' | '40x60' | '60x80'

export interface Attachment {
  id: number
  url: string
  thumbnailUrl: string | null
  previewUrl: string | null
  previewStatus: string
  filename: string
  mimeType: string | null
  /** null, если хранилище не отдало метаданные объекта. */
  size: number | null
  photoSize: PhotoSize | null
  kind: string
}

export interface MessageAuthor {
  id: number
  name: string
  role: UserRole
}

export interface AnswerToRef {
  id: number
  createdAt: string
  body: string
}

export interface Message {
  id: number
  orderId: number
  kind: MessageKind
  body: string
  createdAt: string
  author: MessageAuthor
  answerToId: number | null
  answerTo?: AnswerToRef | null
  attachments: Attachment[]
}

export interface OrderEvent {
  id: number
  orderId: number
  field: string
  oldValue: string | null
  newValue: string | null
  actor: MessageAuthor | null
  // 'bluesales' — изменение пришло из BlueSales, а не от пользователя
  source: string | null
  createdAt: string
}

export type ChatType = 'PUBLIC' | 'PRIVATE'
export type ChatMemberRole = 'MEMBER' | 'MODERATOR'

export interface ChatMemberUser {
  id: number
  username: string
  name: string
  role: UserRole
}

export interface ChatMember {
  userId: number
  role: ChatMemberRole
  joinedAt: string
  user: ChatMemberUser
}

export interface ChatListItem {
  id: number
  name: string
  type: ChatType
  createdById: number | null
  createdAt: string
  updatedAt: string
  notificationsEnabled: boolean
  members: ChatMember[]
  lastMessageAt: string | null
  lastMessage: {
    id: number
    body: string | null
    createdAt: string
    author: MessageAuthor
  } | null
}

export type NotificationType = 'CHAT_MESSAGE' | 'ORDER_STATUS'

export interface ChatMessageNotificationPayload {
  chatId: number
  chatName: string
}

export interface OrderStatusNotificationPayload {
  orderId: number
  orderNumber: string
  statusId: number
  statusName: string
}

export interface AppNotification {
  id: number
  type: NotificationType
  payload: ChatMessageNotificationPayload | OrderStatusNotificationPayload
  readAt: string | null
  createdAt: string
  updatedAt: string
}

export interface NotificationsPage {
  items: AppNotification[]
  nextCursor: number | null
  hasMore: boolean
}

export interface NotificationStatusSetting {
  statusId: number
  deliveryManagerNames: string[]
  onboardingManagerNames: string[]
  sketchDesignerNames: string[]
  revisionDesignerNames: string[]
}

export interface NotificationSettings {
  statuses: NotificationStatusSetting[]
  /** @deprecated используйте statuses */
  orderStatusIds?: number[]
}

export interface ChatMessage {
  id: number
  chatId: number
  body: string | null
  createdAt: string
  updatedAt: string
  author: MessageAuthor
  attachments: Attachment[]
}

export interface CreateChatPayload {
  name: string
  type?: ChatType
  memberIds?: number[]
}

export interface CreateChatMessagePayload {
  body?: string
  attachmentKeys?: string[]
}

export interface OrderMetrics {
  revisionCount: number
  avgRevisionSeconds: number
  openRevisions: number
}

export interface MetricsOverview {
  totalOrders: number
  totalRevisions: number
  avgRevisionSeconds: number
  openRevisions: number
  stuckRevisions: number
  totalSketches: number
  openSketches: number
}

export interface DesignerMetric {
  designerId: number
  name: string
  revisions: number
  avgRevisionSeconds: number
}

export interface RevisionAnalyticsDesigner {
  designerId: number
  name: string
  count: number
  avgWorkingSeconds: number | null
}

export interface RevisionAnalytics {
  workStartHour: number
  workEndHour: number
  tzOffsetMinutes: number
  overall: {
    count: number
    avgWorkingSeconds: number | null
  }
  byDesigner: RevisionAnalyticsDesigner[]
}

export interface SketchAnalyticsDesigner {
  designerId: number
  name: string
  count: number
  avgWorkingSeconds: number | null
}

export interface SketchAnalytics {
  workStartHour: number
  workEndHour: number
  tzOffsetMinutes: number
  // Заказы, где эскиз начали готовить, но он ещё не готов.
  inProgressCount: number
  overall: {
    count: number
    avgWorkingSeconds: number | null
  }
  byDesigner: SketchAnalyticsDesigner[]
}

export interface WorkloadMetric {
  userId: number
  name: string
  username: string
  role: UserRole
  deliveryOrders: number
  onboardingOrders: number
  sketchOrders: number
  revisionOrders: number
  revisionOrdersWithOpenRequest: number
}

export interface AssignmentJournalEntry {
  id: number
  createdAt: string
  field: 'sketchDesigner' | 'revisionDesigner' | string
  source: 'auto' | 'manual'
  direction: OrderDirection | null
  assignee: {
    id: number | null
    name: string | null
  }
  previousAssignee: string | null
  actor: {
    id: number
    name: string
    role: UserRole
  } | null
  order: {
    id: number
    orderNumber: string
    title: string | null
  }
}

export interface LoginResponse {
  accessToken: string
  user: User
}

export interface UploadResponse {
  key: string
  url: string
  filename: string
  mimeType: string
}

export interface CreateMessagePayload {
  body?: string
  kind: MessageKind
  answerToId?: number | null
  attachmentKeys?: string[]
}
