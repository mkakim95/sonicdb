# SonicDB: автодополнение PostgreSQL и ClickHouse — Implementation Plan

> **Для модели-исполнителя:** реализуй только пункт 5 из этого документа, по этапам E1–E6. Если доступен навык `executing-plans`, используй его. Отмечай выполненные шаги. Сначала прочитай актуальные инструкции и перечисленные исходники; сохраняй чужие незакоммиченные изменения.

**Goal:** сделать автодополнение полезным в ежедневных PostgreSQL- и ClickHouse-запросах: правильный диалект, таблицы и колонки из нужной БД, aliases, простые CTE/подзапросы и корректная вставка идентификаторов.

**Architecture:** разделить локальный анализ SQL, словари движков и ленивое чтение metadata. CodeMirror остаётся редактором; подсказки каталога используют существующий metadata pipeline и ограниченный cache. Контекст привязан к движку, маршруту подключения, БД и конкретной версии запроса редактора.

**Tech Stack:** Vue 3, TypeScript, CodeMirror 6, `@codemirror/lang-sql`, `@codemirror/autocomplete`, Tauri 2, Rust, Vitest, Playwright/WebKit.

**Spec:** требования ниже являются заданием на реализацию. Сохрани ограничения [ADR-007: SQL Editor](../../architecture/ADR/ADR-007-editor.md), [ADR-005: Session Model](../../architecture/ADR/ADR-005-session-model.md) и совместимость с [пунктами 1–2](./2026-09-25-edit-conflicts-and-workspace-restore.md) и [пунктами 3–4](./2026-09-25-sql-files-and-connection-url.md).

**Исходная точка анализа:** 25 сентября 2026, HEAD `58077b2`, рабочая копия была чистой. Это анализ исходников; тесты приложения при подготовке документа не запускались. Перед реализацией проверь изменения после этой точки, не откатывай проект к ней.

## Общие ограничения

- Сохрани CodeMirror 6 и существующий компактный popup. Не добавляй Monaco, language server, AI-подсказки, облачный сервис или новый экран настроек.
- Автодополнение не выполняет редактируемый SQL, EXPLAIN, PREPARE и запросы к пользовательским данным. Разрешены только существующие чтения каталога по запросу подсказок.
- Открытие приложения, восстановление вкладки и смена подключения сами по себе не запускают чтение каталога. Локальные keywords/functions работают без сети.
- Metadata читается через отдельное metadata-соединение. Не отправляй catalog SQL в рабочую транзакцию ради каждого нажатия клавиши.
- Сохрани нынешние Run/Run All, selection priority, форматирование, undo, выбор текста, позиционирование ошибок, pending edits и управление результатами.
- Не меняй defaults подключения, TLS, SSH, пароли и ограничения видимости объектов. Не загружай все колонки всей БД заранее.
- Полная семантическая проверка SQL, автоматическое построение JOIN, раскрытие `*` в текст запроса и инспекция типов выражений не входят в эту итерацию.
- Не реализуй заново пункты 1–4 и не делай общий рефакторинг metadata/session manager.
- Commit, push, PR, публикация и сборка релиза не входят в задание.

## Что есть сейчас и где реальные пробелы

| Участок | Текущее поведение | Доработка |
|---|---|---|
| `src/editor/config.ts` | `hintless`, `schemaCompletionSource` и language data используют PostgreSQL | Выбирать диалект по engine независимо от загрузки metadata |
| `src/metadata/completion.ts` | Есть tables/views, search_path и колонки одной таблицы через alias | Добавить контекст clause, области видимости, quoting и оба движка |
| `relationForQualifier` | Сканирует FROM/JOIN всего statement, приводит unquoted names к lowercase | Не смешивать вложенные scope; сохранить правила регистра ClickHouse |
| `hintSource` | Regex распознаёт простой qualifier и незаключённый в кавычки column prefix | Поддержать незавершённые quoted identifiers, несколько компонентов и точный диапазон замены |
| `sqlNamespace` | Подмешивает search_path relations в children первой схемы | Не загрязнять явно квалифицированную схему чужими таблицами |
| `loadCompletionSchema` | PostgreSQL читает до 50 схем последовательно; ClickHouse — текущую БД | Читать нужные области лениво; квалифицированный запрос может адресовать другую схему/БД |
| `loadRelationColumns` | Возвращает колонкам label/type/detail | Сохранить точные имена и информацию о неполноте ответа |
| `useConsoleMetadata.ts` | TTL 15 минут, dedup pending, targetKey в ключе, invalidation | Добавить ограничение роста cache, generation и проверки устаревших результатов |
| Truncation | Не все дочерние `truncated` попадают в completion status; для CH он выставлен false | Честно сообщать о неполных relations/columns и других лимитах |
| ClickHouse session | Backend уже читает currentDatabase после возможного USE; frontend snapshot не содержит эту БД | Использовать подтверждённую текущую БД для unqualified completion |

В установленном `@codemirror/lang-sql` нет экспортируемого ClickHouse dialect. Есть `SQLDialect.define`; проверь фактическую установленную версию перед работой. Существующие тесты `tests/console-completion.test.ts` покрывают базовые PostgreSQL aliases/search_path и загрузку ClickHouse tables, но не весь описанный ниже контракт.

## Review Focus

1. PostgreSQL search_path shadowing и явное `public.table` не должны выдавать таблицу другой схемы. Проверки E2/E3.
2. Alias из соседнего statement, вложенного SELECT или чужого CTE не должен давать колонки в текущем scope. Проверки E2/E4.
3. ClickHouse сохраняет регистр имён, quoting и текущую БД; PostgreSQL-правила нельзя применять к нему автоматически. Проверки E1/E5.
4. Ответ старого подключения/поиска после переключения вкладки, USE или invalidation нельзя показать в новом контексте. Проверки E3/E5/E6.
5. Медленный/недоступный каталог и большой SQL не должны блокировать ввод, локальные подсказки или запуск запроса. Проверки E3/E6.

---

## 5. Требуемое поведение

### 5.1. Диалект и локальные подсказки

- PostgreSQL и ClickHouse имеют отдельные language configurations и словари. Передавай engine явно из выбранного подключения; отсутствие metadata loader не означает PostgreSQL.
- Без выбранного подключения сохрани нынешний PostgreSQL fallback. После выбора ClickHouse диалект меняется немедленно, даже offline, без metadata-запроса.
- Переключение диалекта через Compartment не пересоздаёт документ, не сбрасывает selection/scroll/undo и не считается пользовательской правкой.
- Общие SQL keywords показываются в подходящем контексте. Engine-specific keywords, functions и types не смешиваются между движками.
- Минимум PostgreSQL: существующий словарь плюс корректные предложения `RETURNING`, `ON CONFLICT`, `ILIKE`, `jsonb`, `uuid`; функции `count`, `sum`, `coalesce`, `date_trunc`, `now`, `jsonb_build_object`, `string_agg`.
- Минимум ClickHouse: `PREWHERE`, `FINAL`, `ARRAY JOIN`, `LIMIT BY`, `SETTINGS`, `FORMAT`, `SAMPLE`, `QUALIFY`; типы `UInt64`, `String`, `DateTime64`, `Nullable`, `LowCardinality`, `Array`, `Tuple`, `Map`; функции `count`, `sum`, `countIf`, `sumIf`, `uniqExact`, `argMax`, `toDateTime`, `toStartOfInterval`, `JSONExtractString`.
- Храни небольшие проверяемые словари в исходниках. Не скачивай их при запуске и не обещай полный список функций конкретной версии сервера. Discovery UDF, перегрузок и argument hints отложено.
- Functions вставляются как имя без автоматически добавленных аргументов/скобок. Это сохраняет корректность уже набранного `func(` и не требует отдельной snippet-системы.
- Правила quoted identifiers/strings/comments различаются: PostgreSQL double quotes, E-strings и dollar quotes; ClickHouse double quotes/backticks, backslash escapes, поддерживаемые SQL/C-style comments и heredocs. Внутри комментария или строкового литерала popup SQL-подсказок не открывается даже по Ctrl+Space.
- В незавершённом quoted **identifier** подсказки разрешены. Не путай его со строковым литералом.

CodeMirror предоставляет расширяемые SQL dialects: [lang-sql](https://github.com/codemirror/lang-sql). Различия quoting/case нужно сверять с [PostgreSQL Lexical Structure](https://www.postgresql.org/docs/current/sql-syntax-lexical.html) и [ClickHouse Syntax](https://clickhouse.com/docs/reference/syntax). Для ClickHouse не считай любое `#` комментарием без проверки правил поддерживаемой версии; generic lexer option может быть шире реального синтаксиса.

### 5.2. Таблицы, схемы и БД

| Контекст | Предложения |
|---|---|
| `FROM `, `JOIN ` | Доступные tables/views и видимые CTE текущего statement |
| PostgreSQL `FROM sales.` | Только relations схемы sales выбранной БД |
| ClickHouse `FROM analytics.` | Relations БД analytics того же профиля |
| `SELECT o.` при `FROM orders AS o` | Только колонки orders, с учётом разрешения relation |
| `SELECT ord` при `FROM orders o` | Подходящие колонки текущего scope и локальные functions/keywords |
| PostgreSQL `UPDATE table SET ` | Колонки target table |
| `INSERT INTO table (` | Колонки target table; generated restrictions не выдавать за анализ корректности INSERT |
| PostgreSQL `DELETE FROM table WHERE ` | Колонки target table |

- PostgreSQL unqualified names разрешаются по подтверждённому search_path в серверном порядке. При одинаковом имени в двух схемах не предлагай колонки случайного первого совпадения.
- Отдели lookup unqualified relations от дерева квалифицированных имён: добавление видимых таблиц из sales не должно заставить `public.` предлагать sales-only table.
- ClickHouse unqualified names относятся к подтверждённой текущей БД; `other_db.table` может грузить metadata другой БД этого профиля по явному qualifier.
- Не поддерживай cross-database PostgreSQL completion как будто это схема. Трёхчастное `schema.table.column` допускается для корректно связанного relation reference; это не доступ к другой PostgreSQL БД.
- Если alias скрывает имя таблицы, квалификация исходным именем не должна обходить alias lookup. Если qualifier может означать и alias, и schema/database, приоритет определяется clause и SQL scope.
- В expression clauses подсказки колонок берутся только из реально упомянутых relations, а не из всех таблиц каталога. Для aliases покажи источник и тип колонки в detail.
- При JOIN и совпадающих именах колонок предлагай квалифицированные варианты `o.id`, `u.id`; не вставляй заведомо неоднозначное голое `id`. В USING учитывай общий столбец отдельно; если совместное разрешение не доказано, не делай уверенную unqualified-подстановку.
- При явном `o.` не домешивай колонки других relations, functions и keywords. Неизвестный qualifier не должен возвращать произвольные колонки как fallback.
- Для ClickHouse `PREWHERE` и `QUALIFY` — expression contexts; `FINAL` и `SAMPLE` не становятся alias; `ARRAY JOIN` не считается обычным JOIN новой таблицы. Типы элементов массивов и alias из сложного ARRAY JOIN выводить не требуется.

### 5.3. SQL scope, CTE и незавершённый ввод

Локальный анализ должен работать с частично написанным SQL. Не требуй, чтобы запрос сначала успешно распарсился сервером.

- Ограничивай поиск текущим statement и ближайшим query block. FROM справа от курсора участвует в анализе: `SELECT o.| FROM orders o` — обычный сценарий.
- Строки, comments, quoted names с точкой/`;` не создают ложные clauses и statement boundaries. Позиции CodeMirror считаются в UTF-16; Unicode/emoji до курсора не сдвигают замену.
- Вложенный query block имеет собственные aliases. Одинаковый alias во вложенном SELECT скрывает внешний; aliases соседних subqueries и ветвей UNION не смешиваются.
- Для PostgreSQL поддержи простой correlated subquery, где видимый внешний alias не перекрыт внутренним. Не распространяй это автоматически на ClickHouse или нелатеральную derived table: неподдержанный scope даёт ограниченные подсказки.
- Поддержи нерекурсивные CTE с явным списком колонок и простым SELECT projection, а также derived tables вида `(SELECT ...) AS x`.
- Получай названия выходных колонок из явного списка CTE, `AS alias` и прямой ссылки на колонку. Для `SELECT *`/`alias.*` используй metadata только уже разрешённых источников в пределах бюджета.
- Если имя выражения нельзя вывести уверенно, пропусти эту выходную колонку. Не выдавай колонки исходной таблицы, которых нет в projection подзапроса.
- Явный список CTE имеет приоритет над именами SELECT. CTE скрывает одноимённую physical table только там, где это разрешено scope; self-reference нерекурсивного CTE не резолвится бесконечно.
- PostgreSQL и ClickHouse допускают CTE, но ClickHouse также имеет scalar `WITH expr AS name`. Не трактуй scalar alias как relation. Для простого scalar alias допустима локальная expression-подсказка без выдуманного типа.
- Recursive CTE: если есть явный список колонок, можно предложить его; рекурсивный вывод остальных колонок не требуется. Ограничь глубину анализа, не допускай зацикливания.
- Вне гарантированного подмножества сохраняй базовые keywords и известные локальные имена, но не подставляй колонки случайной таблицы.

Семантика CTE: [PostgreSQL WITH](https://www.postgresql.org/docs/current/queries-with.html), [ClickHouse WITH](https://clickhouse.com/docs/reference/statements/select/with). Не переносить целиком правила одного движка на другой.

### 5.4. Вставка, поиск и управление popup

- `label` показывает настоящее имя; `apply` вставляет SQL, корректный для выбранного движка. Замена охватывает только редактируемый token, не весь qualifier или запрос.
- Сохраняй существующий quoting style, если пользователь уже начал quoted identifier. Не добавляй вторую открывающую/закрывающую кавычку при завершении имени внутри готовой пары.
- Без начатых кавычек quote имена, которым это требуется: пробел, дефис, зарезервированное слово, регистр PostgreSQL и специальные символы. Используй engine-aware quoting из `src/metadata/tableData.ts` или общий helper на его основе.
- PostgreSQL unquoted relation lookup следует folding lowercase; quoted lookup точный. ClickHouse exact names сохраняют регистр. Поиск в popup может быть case-insensitive, но вставка и разрешение relation не меняют фактическое имя.
- Имя колонки с точкой — один identifier, если так оно пришло в metadata; не разбивай его автоматически на alias и column. Вывод JSON/Tuple/Nested subfields сверх возвращённых колонок не входит в задачу.
- Удаляй дубликаты с одинаковым смыслом и apply, сохраняя варианты от разных relations. Приоритет: подходящие локальные identifiers текущего scope, catalog objects, затем functions/keywords. Prefix matches выше слабых fuzzy matches; не создавай ML ranking.
- Ctrl+Space явно вызывает подсказки, Escape закрывает, Enter принимает выбранный вариант по обычным правилам CodeMirror. Не меняй существующий смысл Tab без необходимости.
- Cmd+Enter/Shift+Cmd+Enter сохраняют Run/Run All и не принимают подсказку вместо запуска. Проверить открытый popup и русскую раскладку.
- Одна принятая подсказка — одна операция undo. Не форматируй весь запрос после принятия.

### 5.5. Metadata, session context и ограничения

- Идентичность metadata: engine + profileId + targetKey + effective database. Search_path дополнительно влияет на **разрешение**, но не должен дублировать cache каждой физической таблицы.
- Если профиль уже изменён, а открытая SQL session относится к прежнему маршруту, не запрашивай подсказки нового сервера как будто они относятся к старой сессии. До согласования route доступны локальные подсказки.
- Не исполнявшиеся `SET search_path`/`USE` в тексте не меняют текущую БД/путь для completion. Используй server-confirmed state после исполнения.
- PostgreSQL использует уже существующий snapshot.searchPath. Изменение/RESET/rollback SET LOCAL должны отражаться в подсказках без переоткрытия вкладки.
- ClickHouse: добавь в SessionSnapshot подтверждённое `currentDatabase: string | null` либо эквивалентное явно названное поле. Используй уже существующее чтение currentDatabase после возможного USE; не делай дополнительный запрос на каждую подсказку.
- Текущее поле adapter.ran_in относится к истории выполнения и не заменяет current database после batch с USE. Передавай состояние БД, оставшееся **после** выполнения, сохрани семантику history.
- До открытия сессии можно использовать выбранную в toolbar БД. Если после возможного USE текущую БД подтвердить не удалось, не продолжай уверенное unqualified completion по старой БД; доступны локальные и явно qualified hints. Disconnect очищает server-confirmed context.
- Pending requests объединяются по точному ключу. Ответ может заполнить только подходящую generation cache; consumer после abort, смены tab/document/engine/route/db/search_path не показывает старый список.
- При `metadata-invalidated`, ручном Refresh и TTL сбрасываются relations и columns; cache-backed CompletionConfig и замыкания не должны удерживать снятые с учёта данные как актуальные.
- Истёкший ответ того же маршрута можно временно показать как stale с краткой подписью; ответы другого маршрута не показываются никогда. После ошибки следующий явный запрос может повторить загрузку, без бесконечного retry на каждую клавишу.
- Читай PostgreSQL search_path schemas по необходимости, прочие — по явному qualifier. Для ClickHouse не сканируй все БД перед первой подсказкой. Локальные keywords/functions не ожидают catalog promises.
- Сохрани TTL **15 минут** и предел **50 namespaces** для автоматической широкой загрузки. Явно набранный namespace может загружаться адресно вне первых 50, с теми же backend limits.
- Backend `MAX_CHILDREN` сейчас **1000**. Сохраняй `truncated` для каждого ответа relations/columns. Не считай недостающий объект доказательством отсутствия и не обещай полный каталог.
- При ограничении показывай компактный статус `Completion is partial` с причиной, а не всегда `first 50 schemas`. Не добавляй full-catalog scan или unbounded pagination как способ скрыть truncation.
- Ограничь cache frontend: максимум **100 route/database contexts** и **500 relation-column entries**, LRU для неиспользуемых записей; pending records и loader/config references тоже должны освобождаться. Общие данные текущего запроса не удаляй до завершения consumer.
- На одну попытку подсказок загружай колонки максимум **16 referenced relations**, параллелизм не выше **2** на профиль; сверх лимита показывай partial. Alias-specific запрос к одной таблице не расходует запросы на остальные.
- Для локального scope analysis предел **32 вложенных query blocks** и **100 000 UTF-16 units текущего statement**. При превышении — безопасный локальный fallback и partial status. Не обрезай SQL посреди строки и не угадывай scope из обрезка; используй incremental syntax tree/индекс границ либо откажись от сложного анализа.
- Metadata reads имеют существующие backend timeouts; consumer перестаёт ждать через **2 секунды** и оставляет локальные/готовые подсказки. Это не отменяет общий запрос другого consumer и не отменяет SQL пользователя. Поздний cache refresh не должен сам открывать уже закрытый popup.

### Явные границы первой реализации

Temporary tables и DDL, ещё не закоммиченный в рабочей PostgreSQL-транзакции, могут быть невидимы отдельному metadata-соединению. Не обещай их полноценное автодополнение и не используй одноимённую permanent table как подтверждённую замену известного session-only source. Произвольные SET ROLE, изменения parser settings и полный type inference также не входят в гарантированный контракт. Укажи эти ограничения в документации; редактирование и выполнение SQL должны оставаться доступны.

---

## Этапы реализации

### E1. Отдельный диалект и словарь для каждого движка

**Создать:** `src/editor/sqlDialects.ts`, `src/editor/sqlBuiltins.ts`, `tests/sql-dialects.test.ts`.

**Изменить:** `src/editor/config.ts`, `src/components/SqlEditor.vue`, `src/App.vue`, типы completion в `src/metadata/useConsoleMetadata.ts`.

Рекомендуемые интерфейсы; опирайся на существующий Engine:

```ts
import type { Engine } from "../connections/types";
import type { SQLDialect } from "@codemirror/lang-sql";
import type { CompletionLoader } from "../metadata/useConsoleMetadata";
import type { Extension } from "@codemirror/state";

export function dialectFor(engine: Engine): SQLDialect;
export function sqlLanguageFor(
  engine: Engine,
  loader: CompletionLoader | null,
): Extension;
```

- [x] Добавь failing tests engine selection без loader, отдельного ClickHouse словаря, quoted identifiers/strings и принятия подсказки с точным case.
- [x] Определи ClickHouse через SQLDialect.define на возможностях установленной версии. Не используй PostgreSQL/MySQL dialect как незаметную окончательную замену.
- [x] Выдели локальный keyword/function source, независимый от async metadata. Защита comments/literals применяется и к нему, и к catalog source.
- [x] Передай engine до SqlEditor и в Compartment cache key; один loader/null не определяет язык.
- [x] Проверь engine switch → undo/redo, selection, scroll и исходный SQL: языковая переконфигурация их сохраняет.

### E2. Контекст SQL и точная вставка identifiers

**Создать:** `src/editor/completionContext.ts`, `src/editor/completionApply.ts`, `tests/completion-context.test.ts`, `tests/completion-apply.test.ts`.

**Изменить:** `src/metadata/completion.ts`, `src/editor/config.ts`; `src/queries/statement.ts` только если нужен небольшой общий helper границ без изменения Run semantics. При таком изменении обязательно прогнать `tests/sql-statement.test.ts`.

Не заменяй текущий regex ещё одним большим regex. Построй ограниченный scope analysis поверх CodeMirror syntax tree и/или небольшого dialect-aware tokenizer. Общие правила lexical boundaries согласуй с statementAt, но completion не должен зависеть от selection-priority execution API.

```ts
import type { Engine } from "../connections/types";

export interface CompletionRequestContext {
  engine: Engine;
  statementFrom: number;
  statementTo: number;
  replaceFrom: number;
  replaceTo: number;
  prefix: string;
  qualifier: string[]; // декодированные компоненты, не split по точкам в кавычках
  mode: "relation" | "expression" | "targetColumn" | "type" | "none";
  partial: boolean;
}
// Разбор должен также вернуть bindings/scopes, ссылающиеся на диапазоны
// текущего EditorState; их внутреннюю структуру держи в completionContext.ts.
```

- [x] Добавь тесты FROM после курсора, JOIN, DML target columns, quoted aliases, comments/literals, двух statements и alias shadowing.
- [x] Реализуй clause classification и scope bindings с явным engine; unknown/неоднозначный контекст даёт ограниченный результат, а не случайную таблицу.
- [x] Раздели поиск relation и unqualified search_path resolution. Исправь подмешивание чужих relations в явно квалифицированную первую схему.
- [x] Реализуй apply identifiers с точными replaceFrom/replaceTo и engine-aware escaping. Тестируй фактически получившийся текст, а не только список labels.
- [x] Добавь тесты Unicode/emoji offsets, кавычки в имени, точка внутри имени, незакрытая кавычка и курсор в середине token.
- [x] Проверь точную вставку разных JOIN columns; отсутствие неразрешённого bare id при двух источниках.

### E3. Ленивый каталог, bounded cache и stale-response guards

**Изменить:** `src/metadata/completion.ts`, `src/metadata/useConsoleMetadata.ts`, `src/editor/config.ts`, статус в `src/App.vue`.

**Создать:** `tests/use-console-metadata.test.ts`. **Расширить:** `tests/console-completion.test.ts`.

- [x] Добавь тест zero reads до первого запроса completion; локальный source возвращает результат при никогда не завершающемся catalog promise.
- [x] Добавь targeted namespace/database loading и получение колонок только referenced relations. Alias completion к одной таблице должно приводить к одному column listing на холодном cache.
- [x] Передавай признак неполноты в typed result вместо потери его при преобразовании в Completion[]. Например `{ items, truncated }` для columns и агрегированный status для UI.
- [x] Реализуй keys, generation, dedup, TTL, LRU и consumer deadline по разделу 5.5. fake timers/deferred promises предпочтительнее реального ожидания в unit tests.
- [x] Проверь invalidation во время pending load, смену route с тем же profileId, переключение табов/движка, unmount и отсутствие повторного использования старых loader closures.
- [x] Проверь truncation дочерних schema/relations/columns, 51-ю явно набранную схему, 17 relations в JOIN, eviction после 101 context/501 column entry.
- [x] Обнови подпись статуса: она объясняет конкретный partial/stale/offline case и не мешает редактору. Не создавай toast на каждую неудачную подсказку.

### E4. Простые CTE и derived tables

**Изменить:** `src/editor/completionContext.ts`, `src/editor/config.ts`, `tests/completion-context.test.ts`, `tests/console-completion.test.ts`.

- [ ] Добавь тесты CTE с явными именами, SELECT aliases, chain из двух CTE, derived SELECT и `alias.*` при известном metadata.
- [ ] Реализуй output-column projection для ограниченного подмножества из 5.3. Не запрашивай columns physical table по имени совпавшего CTE.
- [ ] Добавь проверки shadowing, self-reference и depth limit; неизвестное выражение не создаёт выдуманную колонку.
- [ ] Для ClickHouse различи relation CTE и scalar WITH alias. Не переносить PostgreSQL correlated visibility в неподдержанный ClickHouse контекст.
- [ ] Проверь изменение CTE projection во время pending metadata: принятый список относится к новому документу или отклоняется как устаревший.

### E5. Состояние search_path и ClickHouse USE

**Изменить по необходимости:** `src-tauri/src/queries/model.rs`, `src-tauri/src/queries/clickhouse.rs`, `src-tauri/src/queries/mod.rs`, `src/queries/sessions.ts`, `src/App.vue`, `src/metadata/useConsoleMetadata.ts`.

**Тесты:** `tests/query-sessions.test.ts`, `tests/use-console-metadata.test.ts`, существующие Rust query tests/live tests. Сначала найди все constructors SessionSnapshot, чтобы добавить новое поле согласованно, включая mocks.

- [ ] Добавь тест PostgreSQL SET/RESET/SET LOCAL + rollback: completion использует подтверждённый путь конкретной вкладки; другая вкладка не меняется.
- [ ] Добавь snapshot field текущей БД ClickHouse, заполняемый из уже подтверждённого adapter state после выполнения. Не подменяй history.ran_in и requested database одним полем.
- [ ] Добавь тест успешного USE, failed USE, batch с USE, read-back failure, disconnect/reconnect. Не угадывай server state по последнему вхождению `USE` в тексте.
- [ ] Frontend выбирает effective database для hints и отображения текущего SQL context; при unknown state не показывает старую БД как подтверждённую. Persisted binding и новое соединение сохраняют согласованную явную семантику; не меняй их молча от нажатия completion.
- [ ] Убедись, что любые дополнительные служебные чтения в этом этапе привязаны к окончанию SQL execution, не запускаются по клавише и не создают result/history entries.

### E6. Приёмочные сценарии, производительность и документация

**Создать:** `tests/ui/autocompletion.spec.ts`. **Расширить:** `tests/ui/query-console.spec.ts`, при затронутых shortcuts — `tests/shortcuts.test.ts`.

| Сценарий (`|` — курсор, не часть SQL) | Проверить |
|---|---|
| PG `SELECT o.| FROM orders o` | Колонки orders из первой подходящей search_path schema |
| PG `SELECT p.| FROM public.orders p` | Только public.orders при наличии sales.orders |
| PG `SELECT * FROM public.|` | Sales-only table не появляется как public table |
| `SELECT | FROM orders o JOIN users u ON o.user_id=u.id` | Среди совпадающих id есть квалифицированные o.id/u.id |
| `WITH recent(order_id) AS (SELECT id FROM orders) SELECT r.| FROM recent r` | order_id, без утечки исходного id |
| `SELECT x.| FROM (SELECT id AS order_id FROM orders) x` | order_id, не все колонки orders |
| `SELECT o.id FROM orders o WHERE EXISTS (SELECT 1 FROM users o WHERE o.|)` | Внутренний o относится к users |
| CH `SELECT E.| FROM analytics.Events AS E` | Сохраняются E/Events и типы колонок ClickHouse |
| CH `SELECT * FROM events PREWHERE |` | Колонки events, PREWHERE не стал alias |
| CH backtick-quoted alias и имя с пробелом | Корректное escaping и диапазон вставки |
| Колонка UserID, quoted `Order Total`, literal dot в имени | Итоговый SQL сохраняет настоящее имя |
| Comment/string содержит `FROM orders o` или `;` | Нет ложных aliases, boundaries и popup внутри literal |
| CH function `uniqE|`, PG `jsonb_b|` | Только подходящие engine functions с правильным case |
| Source A медленный; пользователь перешёл к B | Ответ A не появляется в popup B |
| БД offline, затем повторный явный запрос | Редактор доступен; retry ограничен; локальные hints остаются |
| CH выполнен `USE analytics`, затем `FROM |` | Подсказки analytics; неисполненный USE ничего не меняет |

- [ ] Unit-тесты проверяют labels, источник, lookup, apply-текст и отсутствие лишних metadata calls. UI-тесты проверяют принятие Enter, Escape, undo, Ctrl+Space и Run с открытым popup.
- [ ] Добавь детерминированный тест большого документа: небольшой активный statement среди длинного скрипта не вызывает перечитывание каталога и quadratic scanning; превышение лимита активного statement даёт fallback без зависания.
- [ ] Замерь отдельно локальные/warm-cache completion на репрезентативном SQL и холодный каталог. Ориентир p95 локального ответа — до 100 ms на машине проверки. Запиши размер документа, число relations/columns, окружение и измерения; не выдавай этот ориентир за гарантированный SLA и не делай flaky CI-assert на wall clock.
- [ ] На disposable PostgreSQL/ClickHouse проверь metadata и применение получившихся SQL identifiers независимым SELECT, затем смену search_path/USE и refresh после DDL. Не используй реальные подключения пользователя.
- [ ] Укажи различие committed DDL, внешнего DDL до Refresh/TTL и объектов, видимых только рабочей сессии. Не объявляй mocked UI проверкой SQL-семантики сервера.
- [ ] Обнови README и раздел completion в ADR-007: возможности, lazy loading, limits, session-only ограничения и поддержанное подмножество SQL. Не меняй остальной roadmap.

## Проверки реализации

Команды из корня репозитория после появления новых тестов:

```bash
npm run test -- tests/sql-dialects.test.ts tests/completion-context.test.ts tests/completion-apply.test.ts tests/console-completion.test.ts tests/use-console-metadata.test.ts
npm run test -- tests/sql-statement.test.ts tests/query-sessions.test.ts tests/shortcuts.test.ts
npm run test:ui -- tests/ui/autocompletion.spec.ts tests/ui/query-console.spec.ts
```

После этапов — существующий общий gate:

```bash
npm run check:all
```

Ignored live-тесты не запускаются обычным cargo test. Для disposable окружения изучи `scripts/test-connections-live.sh`; добавленные live cases должны запускаться явно в подходящем окружении. Если серверные проверки недоступны, перечисли непроверенные сценарии отдельно от прошедших unit/UI tests.

## Критерии готовности и итоговый отчёт

1. PostgreSQL и ClickHouse используют разные диалекты и нужные словари даже без соединения.
2. Таблицы/колонки соответствуют выбранному engine/route/database/search_path и видимому SQL scope.
3. Aliases, JOIN, простые CTE/derived tables и quoted identifiers проходят матрицу приёмки; unsupported SQL не получает выдуманные колонки.
4. Переключение вкладки, USE, invalidation и медленные ответы не показывают чужой каталог.
5. Startup не делает новых eager reads, cache и запросы ограничены, local completion не ждёт сеть.
6. Предоставлены список изменений, фактические проверки и замеры, результаты live cases и ограничения. Не называй автодополнение полным SQL-анализатором или аналогом всего DataGrip.
