# Подключение агента к Металлити

## Доступ

В разделе **Справочник → MCP** администратор нажимает **Создать бессрочный ключ**. У каждого администратора один персональный ключ только для MCP. Он продолжает работать после выхода из CRM. Перевыпуск, отзыв, удаление аккаунта и снятие роли ADMIN отключают старый ключ. Панель управления использует обычный JWT CRM.

Секрет виден только при выпуске. Кнопка **Скопировать ключ** даёт значение для переменной окружения `METALICA_MCP_KEY` на сервере агента. **Скопировать с Bearer** даёт готовое значение заголовка `Authorization`. CRM хранит SHA-256 ключа, последние шесть символов и даты выпуска и последнего обращения.

Ключ даёт доступ ко всем клиентам и заказам организации. Не передавайте ключ в браузер, текст диалога или контекст модели. Сервер вашего приложения должен брать канал и ID из доверенных метаданных диалога и проверять, что запрошенный заказ принадлежит этому клиенту. Ограничьте инструменты, передаваемые модели в клиентском чате. В частности, поиск произвольных клиентов, изменение предоплаты, цен, статусов и удаление требуют отдельных бизнес-правил. Подтверждение удаления строкой защищает от ошибки с ID, но не доказывает согласие человека.

Сервер использует MCP Streamable HTTP в режиме без сессий. Адрес после развёртывания — `https://metallity-crm.ru/api/mcp`. Все POST-запросы должны передавать `Authorization: Bearer <ключ>`, `Content-Type: application/json` и `Accept: application/json, text/event-stream`. Используйте серверный клиент без Origin. Отдельный поток GET и завершение сессии DELETE возвращают 405. OAuth не требуется.

Пример с TypeScript SDK 1.x

```ts
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const key = process.env.METALICA_MCP_KEY;
if (!key) throw new Error('Нет ключа METALICA_MCP_KEY');
const client = new Client({ name: 'sales-agent', version: '1.0' });
const url = new URL('https://metallity-crm.ru/api/mcp');
await client.connect(new StreamableHTTPClientTransport(url, {
  requestInit: { headers: { Authorization: 'Bearer ' + key } },
}));
try {
  const { tools } = await client.listTools();
  const result = await client.callTool({
    name: 'find_customer_orders',
    arguments: { channel: 'telegram', userId: '123456789' },
  });
  if (result.isError) throw new Error(String(result.structuredContent?.code));
  // Передавайте модели только нужные для этой беседы поля result.structuredContent.
} finally {
  await client.close();
}
```

## Начало диалога

1. Вызовите `find_customer_orders`. Канал принимает `max`, `instagram`, `telegram` или `vk`. Передавайте цифровой `userId` строкой, чтобы не потерять точность. Если `found: false`, клиента нет. Если `found: true`, ответ содержит клиента, страницу заказов и остаток `remaining`. Для следующих страниц увеличивайте `offset` на число полученных заказов. Ошибка или неоднозначность не означает отсутствие клиента.
2. Если нужен один заказ, можно сразу вызвать `ensure_order`. Он перебирает страницы BlueSales и возвращает последний по дате заказ клиента независимо от статуса. При совпадении дат выбирается больший ID. При отсутствии заказов создаёт первый. Если клиент неизвестен, для создания нужна секция `newCustomer`. Статусы сверяйте через `list_reference`. Пример аргументов

```json
{
  "channel": "telegram",
  "userId": "123456789",
  "newCustomer": {
    "fullName": "Анна Иванова",
    "crmStatus": { "name": "Обратился" }
  },
  "order": {
    "orderStatus": { "name": "Новый" },
    "goodsPositions": [
      { "goods": { "id": 486959 }, "quantity": 1, "price": 2900 }
    ]
  }
}
```

3. В ответе `ensure_order` используйте `customerId`, `order.id`, `created` и `customerCreated`. ID заказа BlueSales отличается от номера заказа и ID локальной карточки. Для дополнительного заказа передайте в `create_order` поля `customerId`, `order` и стабильный `requestId` вашей операции. Не генерируйте новый ID при сетевом повторе.

## Как указывать ID и названия

Для клиента и заказа всегда передавайте числовой `customerId` или `orderId` BlueSales. Для записей справочника можно использовать ID или точное название. При поиске MCP игнорирует регистр и пробелы по краям. Строка из цифр считается названием. Частичные совпадения доступны только при поиске.

В `set_order_status` укажите одно из полей `statusId` и `statusName`. Для защиты от смены статуса другим менеджером можно добавить `expectedStatusId` или `expectedStatusName`. Если текущий статус отличается, инструмент вернёт `CONFLICT`.

```json
{ "orderId": 12345, "statusName": "В работе", "expectedStatusName": "Новый" }
```

Для `change_customer_tags` можно смешивать названия и ID в одном массиве. Повторы объединяются. Если один тег указан и в `add`, и в `remove`, инструмент вернёт `INVALID_INPUT`.

```json
{ "customerId": 6789, "add": ["VIP", 42], "remove": [15, "Новый клиент"] }
```

При создании и изменении карточек поля `orderStatus`, `crmStatus`, `manager`, `source`, `salesChannel`, `country`, `paymentType` и `goods` принимают число, строку или объект с одним полем `id` или `name`. Для `goods` также доступен объект с `marking`. Для дополнительных полей клиента, заказа и позиции передавайте `fieldId` или `fieldName` вместе с `value`. Пример для `update_customer`

```json
{
  "customerId": 6789,
  "fields": {
    "crmStatus": "Думает",
    "manager": { "id": 51 },
    "customFields": [{ "fieldName": "Размер", "value": "L" }]
  }
}
```

В заказе `deliveryService` принимает 2 («Собственными силами») или 5 («СДЭК»), а `delivery.deliveryType` принимает 0 («Курьер»), 1 («Самовывоз»), 2 («Почта») или 3 («Другой»). Название можно передать строкой вместо числа.

Для преобразования ID в название и обратно MCP использует синхронизированные справочники `list_reference`. Если нужной записи там нет, при преобразовании вернётся `NOT_FOUND`. Названия, которые BlueSales принимает напрямую, можно передавать и до первой синхронизации, например при создании заказа. При нескольких совпадениях MCP вернёт `AMBIGUOUS` и варианты в `details.candidates`. Уточните выбор до повторной записи.

## Каталог и корзина

- `list_products` принимает `query`, `offset`, `limit` и `source`. По умолчанию `auto` запрашивает каталог BlueSales через `goods.get`. Если запрос недоступен, инструмент возвращает товары из синхронизированных заказов с пометкой `source: "history"`. Можно явно выбрать `bluesales` или `history`. При `hasMore` передайте полученные `source` и `nextOffset` как источник и смещение следующей страницы.
- В `items` поле `id` обозначает товар, `price` — цену за единицу в рублях. Значение `null` означает, что цену определить не удалось. При `source: "history"` это цена последнего заказа данного размера. Перед продажей её нужно согласовать.
- `get_cart` принимает `orderId` и возвращает `lines`, суммы и `version`. ID строки `lineId` отличается от ID товара. Две строки могут относиться к одному товару.
- `add_order_product` принимает `orderId`, `version` из `get_cart`, одно из полей `productId` и `productName` и необязательные `quantity` (по умолчанию 1), `size` и `price`. Без `price` инструмент запрашивает актуальную цену BlueSales. При `PRICE_REQUIRED` уточните цену и передайте её явно. Если каталог недоступен и цена указана, MCP может найти ID товара по названию в истории. Историческая цена автоматически не применяется.
- `update_cart` принимает `orderId`, актуальную `version` и одну операцию `change`. Для `update` и `remove` укажите одно из полей `lineId`, `productId`, `productName`. Если товар занимает несколько строк, используйте `lineId`. После записи используйте новую версию из ответа. Примеры значения `change`

```json
{ "action": "add", "position": { "goods": { "id": 486959 }, "quantity": 1, "price": 2900 } }
```
```json
{ "action": "update", "lineId": 123, "fields": { "quantity": 2, "price": 2700 } }
```
```json
{ "action": "remove", "productName": "Кружка" }
```
```json
{ "action": "replace", "positions": [] }
```

Последний пример очищает корзину. Перед записью сервер перечитывает заказ. Версия защищает от уже произошедших изменений. BlueSales не предоставляет в демо атомарной блокировки между чтением и записью.

## Ссылка на оплату и проверка платежа

Вызовите `create_payment_link` с ID клиента **BlueSales** и согласованной суммой в рублях от 1 до 700 000 с точностью до копейки. Тип `pre` означает предоплату, `end` — остаток, `full` — полную оплату.

```json
{ "customerId": 12345, "kind": "pre", "amount": 750.50, "requestId": "order-774-pre-1" }
```

Сохраните `paymentNumber` и передайте клиенту `paymentUrl` целиком, включая часть после `#`. Ссылка открывает одну и ту же форму оплаты. Платёж в ЮKassa создаётся при нажатии клиентом «Оплатить». Для повторов сохраняйте `requestId`. Повтор с тем же клиентом и теми же данными вернёт исходную ссылку, в том числе после оплаты. Изменение суммы или типа с тем же ID вернёт `CONFLICT`. Для новой оплаты нужен новый `requestId`.

Для `check_payment_status` передайте тот же `customerId` и восьмизначный номер платежа строкой. Номер платежа отличается от ID заказа BlueSales.

```json
{ "customerId": 12345, "paymentNumber": "12345678" }
```

При активной попытке CRM проверяет статус в ЮKassa и возвращает `checkedWithProvider: true`. В остальных случаях она читает состояние из базы. Проверка не создаёт платёж. Считайте оплату подтверждённой только при `status: "SUCCEEDED"` и `paid: true`. `READY` означает, что ссылка создана, но оплаты ещё не было. При `PAYMENT_UNAVAILABLE` повторите проверку позже. Подтверждение оплаты относится к конкретной ссылке клиента. Сумму и статус заказа BlueSales эти инструменты не меняют.

## Остальные операции

| Инструмент | Аргументы и назначение |
|---|---|
| `get_customer`, `search_customers` | `customerId` для актуальной карточки или `query` для локального поиска по имени и email |
| `create_customer` | `channel`, `userId`, `customer` с именем и CRM-статусом |
| `update_customer` | `customerId`, `fields`, например `{"crmStatus":{"name":"Обратился"},"phone":"+79990000000"}` |
| `change_customer_tags` | `customerId`, массивы ID и названий `add` и `remove`. Остальные теги сохраняются |
| `create_tag` | `name` для добавления тега в BlueSales |
| `delete_customer` | Только для ключей с явным разрешением, при отсутствии заказов в BlueSales и CRM. Нужны `customerId` и `confirmation` вида `DELETE CUSTOMER 123`. История CRM сохраняется |
| `get_order`, `search_orders` | Полная карточка по `orderId` или список по `customerId` и/или внутреннему номеру `number` |
| `update_order` | `orderId`, `fields`, например `{"customFieldValue":{"fieldId":6678,"value":"Да"}}`. Для комментариев сохраняйте служебную строку Metavista. `prepay` означает внесённую предоплату |
| `set_order_amount` | `orderId`, `amount` после скидки без доставки, опционально `expectedAmount` для сверки. Все денежные суммы в рублях |
| `set_order_status` | `orderId`, `statusId` или `statusName`. Для сверки доступны `expectedStatusId` и `expectedStatusName` |
| `list_reference` | `kind` из `orderStatuses`, `customerStatuses`, `tags`, `sources`, `salesChannels`, `managers`, `countries`, `paymentTypes`, `goods`, `orderFields`, `customerFields`, `positionFields`. Данные справочников ограничены синхронизированной историей |

Схемы полей доступны через `tools/list`. MCP не отправляет сообщения, не удаляет заказы и не принимает произвольные команды BlueSales.

## Проверка результатов

[Демо BlueSales](https://bluesales.ru/app/api/BlueSalesApiDemo/) показывает корзину при создании заказа и часть полей массового обновления. Доступность `goods.get`, фильтра `maxIds`, записи `goodsPositions`, `totalSumMinusDiscount` и отдельных дополнительных полей через `orders.updateMany` нужно проверить на вашей версии BlueSales. Для известного MAX-аккаунта используется связь CRM с повторной проверкой ID в BlueSales. При создании заказа передавайте согласованную корзину сразу в `order.goodsPositions`.

При `isError: true` проверяйте `structuredContent.code`. При `CONFLICT` перечитайте запись, при `AMBIGUOUS` или `MISMATCH` уточните привязку. При `NOT_CONFIRMED` проверьте `details.fields` и актуальную карточку. Часть изменений могла сохраниться. Не сообщайте клиенту об успехе. При `PENDING`, `UNKNOWN_RESULT`, `UPSTREAM` или `INTERNAL` повторите поиск до любых новых записей. Резервирование создания хранится в `McpCreation`. Если результат создания неизвестен, автоматическая повторная отправка с тем же ключом блокируется до ручной сверки. При выключенной входящей синхронизации записи в BlueSales доступны, локальная копия CRM может отставать.

## Проверки

В каталоге backend после обновления Prisma Client и сборки запустите `node --test test/mcp.test.cjs test/mcp-db.test.cjs`. Для теста HTTP и ключей задайте `MCP_TEST_DATABASE_URL` с адресом отдельной тестовой PostgreSQL с актуальной схемой. Тест использует официальный MCP-клиент, а ответы BlueSales и ЮKassa имитирует.
