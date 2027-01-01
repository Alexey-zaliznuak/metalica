import { z } from 'zod';
import type { McpSession } from './session';

const id = z.int().positive().max(2147483647);
const name = z.string().trim().min(1).max(250);
const note = z.string().max(8000);
const amount = z.number().min(0).max(1e9).multipleOf(0.01);
const named = z.strictObject({ name });
const identified = z.strictObject({ id });
const social = {
  channel: z.enum(['max', 'instagram', 'telegram', 'vk']),
  userId: z.string().regex(/^[1-9]\d{0,31}$/).describe('Числовой ID в мессенджере. Передавать строкой, без @.'),
};
const customerId = id.describe('ID клиента BlueSales');
const orderId = id.describe('ID заказа BlueSales, не его номер и не ID в локальной CRM');
const requestId = z.string().regex(/^[a-zA-Z0-9._:-]{1,100}$/).describe('Уникальный ID операции. Сохраните его при повторных вызовах.');
const version = z.string().regex(/^[a-f0-9]{64}$/).describe('Текущая версия корзины из get_cart');
const quantity = z.int().min(1).max(100000);
const paging = { offset: z.int().nonnegative().max(1000000).default(0), limit: z.int().min(1).max(100).default(25) };
const field = z.strictObject({
  fieldId: id,
  value: z.union([note, z.number(), z.boolean(), z.array(name).max(100)]),
});
const customerFields = {
  fullName: name, phone: z.string().max(64), email: z.email().or(z.literal('')),
  address: note, otherContacts: note, comments: note, shortNotes: note,
  country: named, source: named, salesChannel: named, manager: identified,
  crmStatus: named, firstContactDate: z.iso.date(), nextContactDate: z.iso.date(),
  customFields: z.array(field).min(1).max(100),
};
const customer = z.strictObject(customerFields).partial().required({ fullName: true, crmStatus: true });
const delivery = z.strictObject({
  deliveryType: z.int().min(0).max(3), customerName: name.optional(),
  mobilePhone: name.optional(), city: name.optional(), address: note.optional(),
  deliveryDate: name.optional(), beginTime: name.optional(), endTime: name.optional(),
  comments: note.optional(),
});
const position = z.strictObject({
  goods: z.union([identified, named, z.strictObject({ marking: name })]),
  price: amount, quantity, size: name.optional(),
  customFields: z.array(field).max(100).optional(),
});
const positions = z.array(position).min(1).max(100);
const cartChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('add'), position }),
  z.strictObject({ action: z.literal('update'), lineId: id, fields: position.omit({ goods: true }).partial() }),
  z.strictObject({ action: z.literal('remove'), lineId: id }),
  z.strictObject({ action: z.literal('replace'), positions: z.array(position).max(100) }),
]);
export type CartChange = z.infer<typeof cartChange>;
const order = z.strictObject({
  orderStatus: named, goodsPositions: positions.optional(), discount: z.number().min(0).max(1).optional(),
  manager: identified.optional(), deliveryService: z.union([z.literal(2), z.literal(5)]).optional(),
  delivery: delivery.optional(), prepay: amount.optional(), customerComments: note.optional(),
  internalComments: note.optional(), customFields: z.array(field).max(100).optional(),
});
const updateOrder = z.strictObject({
  date: z.iso.date(), manager: identified, internalComments: note, customerComments: note,
  customFieldValue: field, prepay: amount, prepayDate: z.iso.date(), prepayComments: note,
  paymentType: identified, trackingNumber: name, discount: z.number().min(0).max(1),
  delivery,
}).partial();
const reference = z.enum(['orderStatuses', 'customerStatuses', 'tags', 'sources', 'salesChannels',
  'managers', 'goods', 'orderFields', 'customerFields']);
export type Reference = z.infer<typeof reference>;
export type CustomerInput = z.infer<typeof customer>;
export type OrderInput = z.infer<typeof order>;
export type OrderPatch = z.infer<typeof updateOrder>;
export type Identity = { channel: z.infer<typeof social.channel>; userId: string };
export type Page = { offset: number; limit: number };
export type ToolMode = 'read' | 'write' | 'delete';

function tool<S extends z.ZodRawShape>(
  name: string, mode: ToolMode, description: string, shape: S,
  action: (s: McpSession, input: z.output<z.ZodObject<S>>) => Promise<object>,
) {
  const schema = z.strictObject(shape);
  return {
    name, mode, description,
    inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
    execute: (s: McpSession, args: unknown) => action(s, schema.parse(args) as z.output<z.ZodObject<S>>),
  };
}

export const toolCatalog = [
  tool('find_customer_orders', 'read',
    'Начните здесь. Найти клиента по каналу и ID и получить заказы из BlueSales. Пустой список при найденном клиенте означает отсутствие заказов.',
    { ...social, ...paging }, (s, a) => s.find(a)),
  tool('ensure_order', 'write',
    'Найти по каналу и ID. Вернуть последний заказ, при отсутствии заказов создать первый. Если нет клиента, создать только при переданном newCustomer. Для суммы задайте цены и количество в goodsPositions.',
    { ...social, order, newCustomer: customer.optional() }, (s, a) => s.ensure(a, a.order, a.newCustomer)),
  tool('get_customer', 'read', 'Получить карточку клиента, его контакты, теги и CRM-статус.',
    { customerId }, (s, a) => s.getCustomer(a.customerId)),
  tool('search_customers', 'read', 'Поиск по фрагменту имени или email в CRM. Для точного поиска по платформе используйте find_customer_orders.',
    { query: name, ...paging }, (s, a) => s.searchCustomers(a.query, a)),
  tool('create_customer', 'write', 'Создать клиента с привязкой к платформе. При совпадении вернуть существующего.',
    { ...social, customer }, (s, a) => s.createCustomer(a, a.customer)),
  tool('update_customer', 'write', 'Изменить только указанные поля клиента, включая crmStatus.name и дополнительные поля.',
    { customerId, fields: z.strictObject(customerFields).partial() }, (s, a) => s.updateCustomer(a.customerId, a.fields)),
  tool('change_customer_tags', 'write', 'Добавить и/или снять теги по названиям с сохранением остальных тегов.',
    { customerId, add: z.array(name).max(50).default([]), remove: z.array(name).max(50).default([]) },
    (s, a) => s.tags(a.customerId, a.add, a.remove)),
  tool('create_tag', 'write', 'Создать тег в справочнике BlueSales. Существующий тег повторно не создаётся.',
    { name }, (s, a) => s.createTag(a.name)),
  tool('delete_customer', 'delete', 'Безвозвратно удалить клиента без заказов. Только по прямому указанию администратора. Подтверждение DELETE CUSTOMER <ID>.',
    { customerId, confirmation: name }, (s, a) => s.deleteCustomer(a.customerId, a.confirmation)),
  tool('get_order', 'read', 'Получить заказ BlueSales с суммами, статусом, корзиной и дополнительными полями.',
    { orderId }, (s, a) => s.getOrder(a.orderId)),
  tool('search_orders', 'read', 'Заказы клиента или поиск по внутреннему номеру BlueSales. Укажите хотя бы один фильтр.',
    { customerId: customerId.optional(), number: id.optional(), ...paging }, (s, a) => s.searchOrders(a)),
  tool('create_order', 'write', 'Создать дополнительный заказ. Используйте один requestId для всех повторов одной операции. Для первого заказа используйте ensure_order.',
    { customerId, requestId, order },
    (s, a) => s.createOrder(a.customerId, a.requestId, a.order)),
  tool('list_products', 'read', 'Товары и цены за единицу в рублях. Поиск по названию, артикулу или ID. auto сначала запрашивает BlueSales. Если источник history, согласуйте цену перед продажей.',
    { source: z.enum(['auto', 'history', 'bluesales']).default('auto'), query: name.optional(), ...paging }, (s, a) => s.products(a)),
  tool('get_cart', 'read', 'Корзина с ценами, идентификаторами строк и версией для следующей правки.',
    { orderId }, (s, a) => s.cart(a.orderId)),
  tool('add_order_product', 'write', 'Добавить товар по ID из list_products, сохранив остальные позиции. Без price используется текущая цена BlueSales. Указывайте price только для согласованной цены за единицу в рублях.',
    { orderId, version, productId: id, quantity: quantity.default(1), size: name.optional(), price: amount.optional() },
    (s, a) => s.addProduct(a)),
  tool('update_cart', 'write', 'Добавить, изменить или убрать позицию по lineId, либо заменить корзину целиком. Передайте version из get_cart. При конфликте повторно прочитайте корзину.',
    { orderId, version, change: cartChange },
    (s, a) => s.changeCart(a.orderId, a.version, a.change)),
  tool('update_order', 'write', 'Изменить поля заказа. prepay — фактически полученная предоплата, не цена. Для корзины используйте update_cart.',
    { orderId, fields: updateOrder }, (s, a) => s.updateOrder(a.orderId, a.fields)),
  tool('set_order_status', 'write', 'Установить статус из orderStatuses. Можно проверить текущий статус перед сменой.',
    { orderId, statusId: id, expectedStatusId: id.optional() },
    (s, a) => s.status(a.orderId, a.statusId, a.expectedStatusId)),
  tool('set_order_amount', 'write', 'Задать сумму заказа после скидки без доставки в рублях. Не меняет предоплату. Успех только при подтверждении суммы в BlueSales.',
    { orderId, amount, expectedAmount: amount.optional() }, (s, a) => s.amount(a.orderId, a.amount, a.expectedAmount)),
  tool('create_payment_link', 'write', 'Ссылка на оплату для клиента BlueSales. pre — предоплата, end — остаток, full — полная оплата. Передайте согласованную сумму в рублях. Сохраните paymentNumber для проверки. При повторах используйте тот же requestId.',
    { customerId, kind: z.enum(['pre', 'end', 'full']), amount: amount.min(1).max(700000), requestId },
    (s, a) => s.payments.create(a)),
  tool('check_payment_status', 'read', 'Проверить оплату по ID клиента и восьмизначному paymentNumber из create_payment_link. Только SUCCEEDED означает подтверждённую оплату. Новая попытка оплаты не создаётся.',
    { customerId, paymentNumber: z.string().regex(/^[1-9]\d{7}$/) },
    (s, a) => s.payments.check(a.customerId, a.paymentNumber)),
  tool('list_reference', 'read', 'Справочники CRM по синхронизированным данным. Товары и поля собраны из заказов. Возможен поиск по имени.',
    { kind: reference, query: name.optional(), ...paging }, (s, a) => s.reference(a.kind, a.query, a)),
];
