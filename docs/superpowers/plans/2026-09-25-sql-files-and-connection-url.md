# SonicDB: SQL-файлы и подключение через URL — Implementation Plan

> **Для модели-исполнителя:** реализуй только пункты 3 и 4 из этого документа, последовательно. Если доступен навык `executing-plans`, используй его. Отмечай выполненные шаги. Сначала прочитай актуальные инструкции репозитория и перечисленные исходники; сохраняй чужие незакоммиченные изменения.

**Goal:** дать пользователю возможность работать с локальными `.sql`-файлами и создавать PostgreSQL/ClickHouse-подключения вставкой URL в существующую форму.

**Architecture:** файловые операции выполняются Rust-командами через native dialogs; SQL остаётся в существующем CodeMirror workspace. URL разбирается локальной чистой функцией и заполняет существующий ConnectionDraft и отдельное поле пароля; тестирование и сохранение используют текущий connection pipeline.

**Tech Stack:** Vue 3, TypeScript, CodeMirror 6, Tauri 2, Rust, AppKit NSOpenPanel/NSSavePanel, Vitest, Playwright/WebKit.

**Spec:** требования ниже являются заданием на реализацию. Связанный документ — [пункты 1–2: конфликты и восстановление вкладок](./2026-09-25-edit-conflicts-and-workspace-restore.md).

**Исходная точка анализа:** 25 сентября 2026, HEAD `3aa85cc` и текущая рабочая копия. В ней уже есть незакоммиченная реализация пунктов 1–2, включая workspace v2. Это наблюдение исходников, а не подтверждение завершения или тестирования той реализации. Перед началом сверь актуальное состояние; не откатывай файлы к указанному коммиту.

## Общие ограничения

- Сохрани компактность интерфейса: существующие вкладки, форма подключения и небольшие действия меню. Отдельный файловый менеджер и новый мастер подключения не нужны.
- Не реализуй повторно пункты 1–2. Совмести новые поля и lifecycle с их актуальной реализацией, сохрани table context и защиту редактирования.
- SQL из файла никогда не выполняется автоматически. Разбор URL не подключается к серверу и не сохраняет профиль.
- Сохрани приоритет запуска SQL: выделение, запрос под курсором, отдельная команда запуска всего документа.
- Не смешивай Save SQL to File и Submit изменений таблицы: сохранение текста не меняет БД и не делает COMMIT.
- Пароли не становятся полями ConnectionDraft и не попадают в workspace, history, SQLite-профиль, URL summary или диагностические сообщения. Используй существующий credential store.
- Файловая запись доступна в desktop-приложении. Browser preview может показывать недоступность native-команды, но не должен имитировать успешное сохранение.
- Для native dialogs используй имеющиеся AppKit bindings и `tempfile`; не добавляй общий файловый плагин с широкими разрешениями без необходимости.
- Finder file associations, запуск приложения двойным кликом по файлу, drag-and-drop, папки проектов, file watcher, cloud sync и MySQL не входят в эту итерацию.
- Commit, push, PR, сборка релиза и публикация не входят в задание.

## Review Focus

1. SQL изменился или активная вкладка переключилась, пока открыт Save dialog: сохранить нужно захваченный документ исходной вкладки, не потеряв новые правки. Проверки C1/C2.
2. Файл изменён внешним редактором, удалён или недоступен: не затирать его незаметно, не объявлять draft сохранённым. Проверки C1/C3.
3. File dirty state, workspace autosave и pending DB changes — разные состояния, особенно при закрытии и Quit. Проверки C2/C3.
4. URL содержит encoded password, IPv6, нестандартный порт или неоднозначные параметры: адрес и секрет не должны незаметно измениться. Проверки D1/D3.
5. Повторный импорт и ошибка разбора не должны оставлять пароль или настройки от предыдущего URL; TLS не должен ослабляться из-за импорта. Проверки D1/D2.

---

## 3. Открытие и сохранение `.sql`-файлов

### Что есть сейчас

- `src/editor/workspace.ts` управляет вкладками и CodeMirror EditorState; `src/editor/useWorkspace.ts` сохраняет workspace в localStorage. В текущей рабочей копии есть version 2 и необязательный table context.
- У вкладки нет file path, версии файла на диске и состояния «изменён относительно сохранённого файла». `hasText` означает наличие текста, его нельзя использовать как file dirty flag.
- `src-tauri/src/connections/key_picker.rs` уже открывает NSOpenPanel. `src-tauri/src/queries/export.rs` использует NSSavePanel и запись через соседний temporary file с последующим rename.
- `src/platform/useAppLifecycle.ts` обрабатывает клавиши и закрытие. В `src-tauri/src/lifecycle.rs` защищены Quit, закрытие окна и native termination.
- `⌘O` уже занят Go to Table. Вкладки и их контекстное меню находятся в `src/App.vue`, отдельного SqlTabs.vue сейчас нет.

### Пользовательский сценарий

1. Пользователь выбирает `Open SQL File…`, указывает файл, получает обычную SQL-вкладку с именем файла и его текстом.
2. Может выбрать подключение и выполнить SQL обычными командами редактора. Само открытие не создаёт соединение и не запускает запросы.
3. После изменения текста у file tab появляется небольшой dirty indicator. `Save` записывает текст в тот же файл, `Save As…` выбирает новый путь.
4. Для обычной консоли без файла `Save` открывает Save As и после успеха связывает вкладку с файлом.
5. Ошибка записи или отмена диалога оставляет текст, привязку и dirty state прежними.

### Действия и горячие клавиши

| Действие | macOS | Поведение |
|---|---|---|
| Open SQL File… | `⇧⌘O` | Native Open dialog, один файл за операцию |
| Save | `⌘S` | Сохранить активный SQL-документ; без пути открыть Save As |
| Save As… | `⇧⌘S` | Выбрать новый путь |
| Go to Table | `⌘O` | Существующее поведение сохраняется |

Для существующего Ctrl-based fallback используй соответствующие Ctrl-комбинации. Клавиши должны работать по `KeyboardEvent.code` и в русской раскладке. Не перехватывай ввод в открытом modal dialog, IME composition или редактируемом поле другого действия. Native menu и JS keyboard handler не должны запускать операцию дважды.

Добавь действия в native File menu и Save/Save As в существующее меню вкладки. Контекстное меню сохраняет именно выбранную вкладку, даже если активна другая. Не добавляй ряд постоянных кнопок в SQL toolbar.

### Контракт открытия

- Принимай обычный локальный файл `.sql` без учёта регистра расширения, включая Unicode и пробелы в имени. Не открывай directory, FIFO, socket или device как SQL-файл.
- Ограничение первой версии: максимум **1 MiB исходных байтов**, согласованное с текущим лимитом выполнения SQL. Проверяй до большого выделения памяти и ограничивай само чтение, поскольку размер может измениться между stat и read.
- Кодировка — UTF-8, включая UTF-8 BOM. Невалидный UTF-8, UTF-16 и NUL дают понятную ошибку; не делай lossy decoding. Пустой файл допустим.
- В редакторе нормализуй CRLF в LF. Сохраняй исходные uniform LF/CRLF и наличие BOM при записи. Смешанные LF/CRLF нормализуй в LF, показав краткую заметку о нормализации при сохранении. Одинокий CR отклоняй как неподдерживаемые переводы строк.
- Не обрезай пробелы, не добавляй `;`, не форматируй SQL и не добавляй финальный newline без действия пользователя.
- Открытый файл получает собственную вкладку. Текущая консоль не заменяется и не теряет undo history. Для новой file tab подключение из текущей вкладки автоматически не наследуется.
- Повторное открытие того же канонического пути активирует существующую file tab и не перечитывает поверх её draft. Одинаковые basename в разных каталогах — разные вкладки; полный путь доступен в tooltip.
- Символическую ссылку разрешай только при разрешении в regular file; привязывайся к каноническому целевому пути. Save не должен заменить сам symlink новым обычным файлом.
- Отмена Open и ошибка чтения не создают пустую вкладку и не меняют активный документ.

### Контракт сохранения

- Сохраняется весь текст документа, независимо от выделения. В файл попадает только SQL, без results, connection metadata и служебных полей Open Data.
- Перед async-операцией захвати `tabId`, документ и file binding. Результат относится к ним, а не к вкладке, активной после завершения.
- Если пользователь напечатал новый текст во время записи, успешный Save помечает сохранённой только отправленную версию; текущая вкладка остаётся dirty. Undo до сохранённого текста должен снимать dirty indicator.
- Один файл не должен одновременно сохраняться несколькими операциями приложения. Повторное нажатие Save во время записи не запускает конкурирующую запись; новая правка сохраняется следующим явным Save.
- Новый файл записывай в UTF-8 без BOM, с LF. Для открытого файла используй сохранённый формат. Лимит 1 MiB проверяй после кодирования, включая BOM/CRLF.
- Native Save dialog предлагает basename вкладки с `.sql`; если расширения нет — добавляет `.sql`. Иное расширение просит исправить, не дописывает неожиданное `.sql` после него. Cancel — обычный результат, не ошибка.
- Записывай в temporary file в том же каталоге, flush/sync, затем atomic replace. При сбое до replace исходный файл остаётся целым. Не создавай отдельный backup-файл.
- При замене существующего файла сохраняй его обычные permission bits; нельзя превращать read-only файл в writable обходом его разрешений. Для нового файла используй ограниченные права по существующему подходу проекта.
- Сравни версию текущего файла с версией последнего Open/Save перед заменой. Минимум — content digest, а не один mtime. При внешнем изменении, удалении или смене типа откажись от обычного Save, сохрани draft и предложи Save As в другой файл либо Cancel.
- Save As в тот же канонический путь проходит те же проверки; оно не является обходом защиты. При выборе файла, уже открытого в другой вкладке, откажись от перезаписи и укажи эту вкладку.
- Для другого существующего назначения используй native подтверждение замены и проверь, что назначение не изменилось за время подготовки записи. Не обещай блокировку всех внешних редакторов: сравнение и atomic rename не являются универсальным filesystem compare-and-swap.
- После успешного Save As обычная SQL-вкладка привязана к новому пути. Default title следует basename; явно заданное пользователем имя сохраняется, путь виден отдельно. Ошибка или Cancel не меняют binding/title.
- Для Open Data Save/Save As сохраняет **копию SQL страницы** и оставляет вкладку таблицей. File binding и file dirty state у неё не появляются; её pager, pending edits и relation context не меняются.

### Модель документа и workspace

Добавь небольшую отдельную модель, например `src/editor/sqlFiles.ts`. Рекомендуемый persisted контракт:

```ts
export interface SqlFileBinding {
  path: string;                 // канонический абсолютный путь
  diskRevision: string;         // digest исходных байтов последнего Open/Save
  savedTextHash: string;        // digest нормализованного текста этого Open/Save
  lineEnding: "lf" | "crlf";
  bom: boolean;
}

export type SqlFileSaveResult =
  | { status: "saved"; file: SqlFileBinding }
  | { status: "cancelled" }
  | { status: "conflict"; reason: "changed" | "missing" | "notRegular" };
```

Digest вычисляй одинаковым явно определённым алгоритмом, например SHA-256. Для Rust допустима небольшая прямая зависимость `sha2`, если подходящей ещё нет; не используй нестабильный DefaultHasher как persistent revision. На frontend можно использовать Web Crypto для проверки восстановленного текста. Не вычисляй hash всего документа синхронно на каждую клавишу: runtime dirty state сравнивает CodeMirror document с сохранённым baseline.

- `SqlTab.file` необязателен и несовместим с `SqlTab.table`. Большие дубликаты savedText в localStorage не нужны: храни doc и компактные hashes/format.
- После успешного чтения/записи runtime baseline — конкретный сохранённый документ. При восстановлении сравни savedTextHash с восстановленным doc; до окончания проверки не объявляй вкладку clean. Для восстановленного dirty draft, исходного текста которого нет в памяти, сравнивай hash асинхронно с debounce и защитой от устаревшего ответа; совпавший документ может стать runtime baseline.
- Расширь workspace до **v3**, чтение v2/v1 сохрани. Новый ключ `sonicdb.sql-workspace.v3`; миграция не удаляет старые payload. Если к началу работы уже занята v3, согласуй следующий номер с актуальным кодом и явно отрази его в тестах и отчёте.
- Восстановление сохраняет SQL, table context, bindings, порядок и активную вкладку из пункта 2. Новый file binding не даёт права перезаписать текст редактора данными с диска при старте.
- При старте не открывай файловые диалоги и не перечитывай все файлы автоматически. Первая запись проверяет актуальную disk revision. Недоступный путь не должен уничтожать сохранённый SQL.
- Повреждённый file binding сбрасывай до обычной SQL-вкладки с сохранённым текстом и предупреждением; исходный невалидный payload не перезаписывай автоматически, следуя существующей защите workspace parser.
- Autosave workspace и Save to File — отдельные операции. Успешный localStorage.setItem не снимает file dirty state.

### Закрытие и Quit

- Закрытие dirty file tab показывает `Save`, `Don't Save`, `Cancel`. Save закрывает вкладку только после успешной записи и только если её текущий текст больше не dirty. Cancel native-диалога и ошибки записи оставляют вкладку открытой.
- `Don't Save` не пишет на диск; вкладка закрывается. Существующий Restore Closed Tab может вернуть её draft с прежним dirty state в рамках текущего запуска.
- При Quit для dirty file tabs предложи `Save to Files`, `Keep Drafts`, `Cancel`. Keep Drafts доступно только если актуальный workspace успешно сохранён; файлы на диске не изменяются, после запуска draft остаётся dirty.
- Ошибка workspace persistence не позволяет заявлять, что Keep Drafts сохранил работу; сохрани существующее предупреждение о проблеме storage.
- Несколько вкладок закрываются последовательно; Cancel останавливает очередь. Уже выполненные Save остаются сохранёнными, откатывать их не нужно.
- После разрешения file-состояния проходят существующие проверки активных запросов, транзакций и pending DB changes. Save SQL не вызывает Submit/COMMIT, а Submit не помечает файл сохранённым.
- Нельзя закрыть SQL session и удалить вкладку до окончания необходимых решений. Quit из меню, Dock и закрытие окна проходят тот же путь.
- Для scratch SQL-консолей без файла сохраняется нынешний workflow autosave; наличие любого текста не должно внезапно вызывать Save As при закрытии.

### C1. Native файловые команды и проверка содержимого

**Создать:** `src-tauri/src/sql_files.rs`, `src/editor/sqlFiles.ts`, `src/editor/useSqlFiles.ts`. **Изменить:** `src-tauri/src/lib.rs`; `src-tauri/Cargo.toml`/`Cargo.lock` только при обоснованной зависимости. **Образцы:** `src-tauri/src/connections/key_picker.rs`, `src-tauri/src/queries/export.rs`.

- [x] Добавь Rust-тесты чтения: UTF-8/Unicode, пустой файл, BOM, LF/CRLF, mixed EOL, неверная кодировка, NUL, превышение byte limit, directory/special file.
- [x] Реализуй NSOpenPanel/NSSavePanel на main thread, чтение/кодирование/запись на blocking worker. Отмена диалога возвращает отдельный результат.
- [x] Введи команды `open_sql_file`, `save_sql_file`, `save_sql_file_as` и typed frontend API. Open возвращает нормализованный text и binding; Save получает захваченный text/binding и возвращает новый binding только после успешной записи.
- [x] Добавь тесты atomic write в temporary directory: сбой до replace, permission error, внешний UPDATE/DELETE файла, отказ от Save As поверх другого открытого документа, symlink. При каждом отказе исходный файл и draft не меняются.
- [x] Сериализуй операции по каноническому пути; освобождай busy state при ошибке и отмене. Не держи UI/main thread во время дискового I/O.

### C2. Связать файл, вкладку, горячие клавиши и lifecycle

**Изменить:** `src/editor/workspace.ts`, `src/editor/useWorkspace.ts`, `src/platform/useAppLifecycle.ts`, `src/platform/desktop.ts`, `src-tauri/src/lifecycle.rs`, `src/App.vue`; `src/style.css` только для dirty indicator/сообщений. **Тесты:** `tests/workspace.test.ts`, `tests/use-workspace.test.ts`, `tests/shortcuts.test.ts`, новый `tests/use-sql-files.test.ts`.

- [x] Добавь model-тесты file binding, правильного dirty baseline, undo до сохранённого текста, v1/v2 → v3 и повреждённого file binding с сохранением SQL.
- [x] Реализуй открытие/дедупликацию, сохранение исходной вкладки через tab id и документ, название/tooltip/dirty indicator. File tab не получает table context из похожего SELECT.
- [x] Добавь тест async Save: отправили документ A, ввели B, переключились на другую вкладку, завершили запись. На диске A, исходная вкладка содержит B и dirty; другая вкладка не изменена.
- [x] Добавь тест Save As из контекстного меню неактивной вкладки и тест сохранения копии SQL из Open Data без изменения pager/edits.
- [x] Расширь shortcuts и native File menu; сохрани `⌘O` и все существующие SQL/editor shortcuts. Проверь русскую раскладку и отсутствие двойного запуска.
- [x] Расширь close queue и общий Quit path по описанным правилам; file cancellation не должна доходить до session cleanup.
- [x] Добавь тесты Save/Don't Save/Cancel, Keep Drafts, ошибки storage и записи, dirty file вместе с активной DB transaction. Ни одна файловая команда не вызывает execute_query.

### C3. Сквозная проверка и документация

**Создать:** `tests/ui/sql-files.spec.ts`. **Расширить:** `tests/ui/query-console.spec.ts`, `tests/ui/workspace-restore.spec.ts`, `tests/ui/workbench.spec.ts`; соответствующие разделы README.

- [x] E2E с mocked native API: Open → редактирование → Save → Save As → restart. Проверить текст, binding, dirty state и отсутствие автоматического SQL.
- [x] E2E: повторное Open, одинаковые имена в разных каталогах, отмена диалогов, ошибка записи, изменённый внешний файл, close нескольких вкладок.
- [x] E2E: восстановленный dirty draft не заменяется данными диска; первый Save использует прежнюю disk revision, конфликт сохраняет draft.
- [x] На macOS вручную проверить настоящие Open/Save dialogs на временном `.sql`: клавиши, Cancel, native overwrite confirmation, чтение результата независимым способом, отсутствие потери SQL при ошибке.
- [x] Обновить README: доступные действия/клавиши, UTF-8 и 1 MiB, разница workspace autosave и Save to File. Mocked UI не объявлять доказательством настоящей записи на диск.

**Готовность пункта 3:** пользователь может открыть, изменить и сохранить `.sql`; ошибка, отмена, перезапуск или переключение вкладки не теряют текст и не приводят к записи другого документа.

---

## 4. Подключение через вставку URL

### Что есть сейчас

`ConnectionForm.vue` и `useConnectionForm.ts` уже предоставляют ручное редактирование host/port/database/username/TLS/SSH, Test Connection и Save. Пароли передаются отдельно через `PasswordChange`. `TlsMode` содержит только `disable` и `verify-full`. ClickHouse transport использует HTTP/HTTPS, а не native TCP-протокол.

Нужен локальный импорт в существующую форму, без второго механизма подключения.

### Пользовательский сценарий

1. В форме **нового** подключения есть компактное действие `Import URL`, раскрывающее поле `Connection URL` и кнопку `Apply URL`.
2. Пользователь вставляет URL и нажимает Apply. Приложение определяет engine и заполняет обычные поля формы.
3. Пользователь видит итоговые host, port, database, username, TLS, может поправить их и нажать существующие Test Connection / Save.
4. Вставка и Apply не вызывают network requests, загрузку списка БД, сохранение профиля или SQL.
5. В первой версии импорт доступен при создании профиля; редактирование сохранённых подключений остаётся через обычные поля. Это исключает случайный перенос сохранённого секрета на адрес из URL.

При успешном Apply замени весь **набор параметров подключения** новым чистым draft соответствующего engine, сохрани только введённое пользовательское name и folder. SSH, custom CA, selected databases, timeouts и пароль предыдущего импорта не переносятся; явно покажи краткую подпись `Applying a URL replaces connection settings`. Несетевые настройки historyEnabled сохрани. Затем пользователь может включить SSH или добавить CA вручную.

### Поддерживаемые форматы

| Формат | Действие |
|---|---|
| `postgresql://user:password@host:5432/database` | PostgreSQL |
| `postgres://user:password@host/database` | PostgreSQL, порт 5432 |
| `postgresql:///database?host=db.example.test&user=alice` | PostgreSQL с параметрами адреса в query |
| `http://user:password@host:8123/?database=analytics` | ClickHouse HTTP |
| `https://user:password@host:8443/?database=analytics` | ClickHouse HTTPS с проверкой сертификата/hostname |
| `https://host:8443/?database=analytics&user=default&password=secret` | ClickHouse; credentials разбираются, не отправляются как исходный URL |

Это явно ограниченный импорт, а не полный libpq/JDBC parser. PostgreSQL допускает оба URI scheme, percent-encoding, IPv6 и параметры в query: [Connection URIs](https://www.postgresql.org/docs/current/libpq-connect.html#LIBPQ-CONNSTRING-URIS). ClickHouse документирует `database`, `user`, `password` для HTTP-интерфейса: [ClickHouse HTTP](https://clickhouse.com/docs/concepts/features/interfaces/http).

Правила:

- PostgreSQL: один TCP host; порт при отсутствии — 5432. Host обязателен после разбора authority/query. Unix socket и multi-host не поддерживаются.
- PostgreSQL username/database могут отсутствовать: оставь поля пустыми и дай заполнить их перед Test/Save. Не подставляй имя пользователя ОС или имя другой БД; существующая валидация формы остаётся обязательной.
- ClickHouse: только HTTP(S) endpoint с пустым path или `/`; БД берётся из `database`, по умолчанию `default`; пользователь — `default`, если отсутствует. Произвольный `/proxy/path` и `/dbname` отклоняй: текущий transport такой path не использует.
- HTTP(S) без явного порта означает **80/443**, как у URL. Не подменяй его портом 8123/8443 из ручной формы. Явно указанный порт сохраняется, включая нестандартный.
- `clickhouse://`, `clickhouses://`, JDBC, `host=...`, MySQL и shell-команды вроде `psql '...'` возвращают понятную ошибку формата. Не превращай native ClickHouse URL в HTTP-подключение с неверным портом.
- IPv6 в URL принимается в `[]`; в draft.host хранится без скобок, как требует существующий backend. Безскобочный неоднозначный IPv6 отклоняй.
- Не определяй engine по порту или hostname и не угадывай значения по доменам облачных провайдеров.

### Query parameters и TLS

Для PostgreSQL поддержи `host`, `port`, `dbname`, `user`, `password`, `sslmode`, `connect_timeout`; дополнительно `ssl=true` как явно описанный ниже alias. Для ClickHouse — только `database`, `user`, `password`. Остальные параметры отклоняй до изменения формы с сообщением о неподдерживаемом параметре; не отбрасывай их молча.

- Не допускай повторения одного query key. Если параметр уже задан в authority/path и повторён в query, отклоняй неоднозначность, даже если строки совпадают. `ssl=true` вместе с `sslmode` тоже неоднозначно.
- `connect_timeout` — целое число 1–120 и отображается в существующем поле. Ноль, отрицательное, дробное значение и выход за диапазон — ошибка импорта.
- Query `options`, `sslrootcert`, `sslcert`, `sslkey`, `application_name`, `target_session_attrs`, ClickHouse `query`, `session_id` и server settings в этой версии не импортируются. Сообщение должно позволять пользователю понять ограничение; в частности, URL с `query=` не должен выполнить SQL.

| Источник TLS | Значение в форме и сообщение |
|---|---|
| PostgreSQL `sslmode=disable` | `disable`, существующая подпись о незашифрованном соединении |
| PostgreSQL `sslmode=verify-full` | `verify-full` |
| PostgreSQL `sslmode=require`, `verify-ca` или `ssl=true` | `verify-full`; заметка `SonicDB will also verify the server certificate and hostname.` |
| PostgreSQL без TLS-параметра | `verify-full`; заметка `TLS verification is enabled by default for imported PostgreSQL URLs.` |
| PostgreSQL `sslmode=allow`, `prefer`, неизвестное значение, `ssl=false` | Ошибка: выбранный режим не поддерживается импортом; заполнить форму вручную |
| ClickHouse HTTP / HTTPS | `disable` / `verify-full` соответственно |

Это продуктовые правила импорта. Усиление `require`/`verify-ca` до `verify-full` должно быть видно пользователю, а не называться точным воспроизведением libpq. PostgreSQL различает шифрование и проверку hostname: [sslmode](https://www.postgresql.org/docs/current/libpq-connect.html#LIBPQ-CONNECT-SSLMODE). Ручные defaults и TLS transport не переписывай; fallback на plaintext и отключение проверки сертификата при ошибке запрещены.

### Разбор и обращение с паролем

- Чистая функция принимает строку, возвращает parsed result или typed error. Она не обращается к clipboard, storage, сети или Tauri. Clipboard не считывается автоматически — пользователь вставляет текст сам.
- Убери только окружающие пробелы/переводы строк у всего URL. Внутренние raw control characters, NUL, некорректные `%`-последовательности и fragment `#...` отклоняй. После декодирования также отклоняй NUL/control characters в компонентах; обычные пробелы в пароле сохраняй. `%23` внутри пароля допустим.
- Ограничь вход 16 KiB UTF-8. Декодируй компоненты ровно один раз, после структурного разбора; `%252F` становится `%2F`, а не `/`. Не дели credentials простым `split(':')` и не декодируй весь URL до разбора.
- В URI userinfo raw `+` остаётся плюсом. Для PostgreSQL query используй URI percent-decoding с сохранением raw `+`; для ClickHouse HTTP query используй form-style decoding, где raw `+` означает пробел. `%2B` в обоих случаях — плюс. Закрепи это отдельными тестами.
- Сохраняй регистр/пробелы и точное значение декодированного пароля. Не вызывай trim на нём. Username/database проверяются по существующим ограничениям модели; host не может содержать scheme/path/port после разбора.
- Непустой пароль переносится в passwordValue и далее через `{ action: 'replace', value }`. Отсутствующий или явно пустой пароль нового профиля означает пустое поле и `{ action: 'forget' }`; пароль предыдущего импорта удаляется.
- Сырой URL существует только в памяти открытой формы. После успешного Apply очисти его; очищай также при Cancel, закрытии и новом открытии формы. При ошибке можно оставить ввод для исправления, но не копируй его в сообщение об ошибке.
- Поле URL использует `autocomplete="off"`, `spellcheck="false"`, `autocapitalize="off"`. Не записывай URL/parsed object в console.log, persisted store или telemetry.
- Summary строится из проверенных отдельных полей без пароля. Не используй исходный URL даже после примитивного regexp masking: пароль может находиться в query или быть encoded.
- Ошибки не содержат исходный URL, значения credentials и несокращённый неизвестный query key, который сам может содержать секрет. Для неизвестных ключей показывай только короткое безопасное имя `[A-Za-z_][A-Za-z0-9_]*`, остальные называй `unsupported parameter`.
- Apply атомарен относительно формы: при любой ошибке прежние поля/пароль не меняются. Успех сбрасывает старые Test result и database picker data; импорт недоступен во время текущей Test/Save/loadDatabases операции.

### D1. Чистый parser с таблицей контрактов

**Создать:** `src/connections/connectionUrl.ts`, `tests/connection-url.test.ts`. **Использовать:** типы из `src/connections/types.ts`, defaults/validation из `src/connections/form.ts`.

```ts
export interface ParsedConnectionUrl {
  engine: "postgresql" | "clickhouse";
  host: string;
  port: number;
  database: string;
  username: string;
  password: string | null; // null: пароль в URL отсутствует
  tlsMode: "disable" | "verify-full";
  connectTimeoutSeconds: number;
  notices: string[];      // только безопасные фиксированные сообщения
}

export type ConnectionUrlResult =
  | { ok: true; value: ParsedConnectionUrl }
  | { ok: false; code: string; message: string };
// Реализовать export function parseConnectionUrl(raw: string): ConnectionUrlResult.
```

- [x] Напиши table-driven тесты приведённых ниже входов, включая точное значение каждого поля и notices.
- [x] Реализуй структурный разбор, строгую проверку percent-encoding/портов/query keys и mapping в ограниченный контракт SonicDB. Нельзя полагаться только на успешный `new URL()`: он может нормализовать или принять вход, который продукт не поддерживает.
- [x] Добавь проверку, что parser не выбрасывает наружу ошибки с raw input, а возвращает безопасный result. Перечисленные ошибки не должны возвращать частично применяемый draft.

| Вход / условие | Ожидание |
|---|---|
| `postgres://alice:p%40ss%3Aword@db.example.test:5433/app?sslmode=verify-full` | password `p@ss:word`, port 5433, TLS verify-full |
| `postgresql://alice:p%252F@db.example.test/app` | password `p%2F`, заметка о default TLS |
| `postgresql://alice:p+q@[::1]:5432/app?sslmode=disable` | host `::1`, password `p+q`, TLS disable |
| `postgresql:///app?host=db.example.test&user=alice&connect_timeout=15` | host из query, timeout 15, password отсутствует |
| `postgresql://alice@db.example.test/app?sslmode=require` | verify-full и явная заметка об усиленной проверке |
| `https://default:p%2Bass@ch.example.test:8443/?database=analytics` | ClickHouse, password `p+ass`, БД analytics |
| `https://ch.example.test/?user=default&password=p%2Bass&database=analytics` | port 443, password `p+ass` |
| `http://localhost:8123/` | user/database default, без пароля, TLS disable |
| Порт 0, 65536, дробный; пустой host; malformed percent; raw newline | Безопасная ошибка, без изменения формы |
| Повторный `password`, host в двух местах, `ssl` вместе с `sslmode` | Ошибка неоднозначности |
| URL содержит `query=DROP...`, options, sslkey, неизвестный параметр | Отказ от импорта, никаких действий |
| Native ClickHouse, JDBC, multi-host, Unix socket, HTTP `/proxy` | Понятная ошибка неподдерживаемого формата |
| Encoded Unicode, пароль с `%23`, raw `+` в двух типах query | Однократное декодирование по правилам выше |

### D2. Применение в существующей форме

**Изменить:** `src/connections/useConnectionForm.ts`, `src/components/ConnectionForm.vue`; `src/connections/form.ts` только для небольшого shared helper при необходимости. **Тесты:** `tests/use-connection-form.test.ts`, `tests/connection-form.test.ts`.

- [x] Добавь transient URL input, импорт и безопасные error/notices в useConnectionForm. Apply доступен только для нового профиля и завершает работу без IPC.
- [x] Реализуй атомарную замену connection fields из чистого draft. Сохрани name/folder/historyEnabled; сбрось старые secret, SSH, CA, selected databases и Test result.
- [x] Назначай engine/tlsMode/port одним применением результата. Не вызывай после этого `changeEngine()` или `enableSsl()` так, чтобы они заменили импортированный порт на default.
- [x] Добавь тест повторного импорта: PostgreSQL с паролем → ClickHouse без пароля; затем невалидный URL. Старый секрет отсутствует, невалидный ввод не меняет последний корректный draft.
- [x] Добавь тест cloud URL с sslmode=require: verified TLS включён, notice показан, пароль только в PasswordChange; дальнейшее ручное редактирование работает.
- [x] Добавь тест после Apply → Cancel → открыть форму заново: URL, password и notices предыдущего профиля очищены. Summary и ошибки не содержат пароль или raw URL.
- [x] Добавь тест, что Test/Save используют текущий отредактированный draft и существующий API; импорт не обходит Rust validation, credential store и targetKey computation.
- [x] Проверь, что pending async database/test response прежнего состояния не меняет новое импортированное состояние. Сохрани текущие guards и resetDatabases поведение.

### D3. Сквозная проверка URL → профиль

**Изменить:** `tests/ui/connections.spec.ts`, при необходимости `tests/use-connections.test.ts`. **Документация:** README, раздел создания подключения.

- [x] E2E PostgreSQL: открыть новую форму, вставить encoded URL, Apply, проверить поля/TLS/notice, вручную изменить database, Test, Save. Native mock получает decoded password отдельным аргументом и новую database.
- [x] E2E ClickHouse HTTPS: нестандартный порт и query credentials. Проверить отсутствие auto-connect при Apply и сохранение точных параметров после ручного редактирования.
- [x] E2E: невалидный URL, unsupported parameter, отсутствие username/database у PostgreSQL, повторный импорт без password. Ошибки формы понятны, прежний профиль не создаётся/не меняется.
- [x] Проверь секреты в capture вызовов: пароль допустим в аргументе credential action для Test/Save, но отсутствует в draft, profile response, localStorage/workspace и UI summary/errors.
- [x] На disposable PostgreSQL и ClickHouse проверить существующий Test Connection для импортированных параметров. Не использовать сохранённые реальные подключения пользователя. TLS проверить существующим тестовым окружением с валидным сертификатом/CA; ошибка сертификата не включает plaintext fallback.
- [x] Обновить README примерами только с тестовыми credentials, списком поддержанных схем/параметров и явными правилами TLS. Не обещать полную совместимость со всеми libpq/JDBC/native URLs.

**Готовность пункта 4:** URL заполняет понятную редактируемую форму, правильный профиль создаётся существующим способом, пароль и TLS не теряются и не изменяются незаметно.

---

## Проверка реализации

Выполняй из корня репозитория, сначала по изменённому участку:

```bash
npm run test -- tests/workspace.test.ts tests/use-workspace.test.ts tests/use-sql-files.test.ts tests/shortcuts.test.ts
cargo test --manifest-path src-tauri/Cargo.toml --locked sql_files
npm run test -- tests/connection-url.test.ts tests/use-connection-form.test.ts tests/connection-form.test.ts tests/use-connections.test.ts
npm run test:ui -- tests/ui/sql-files.spec.ts tests/ui/query-console.spec.ts tests/ui/workspace-restore.spec.ts tests/ui/workbench.spec.ts tests/ui/connections.spec.ts
```

После обоих пунктов выполни существующий общий gate:

```bash
npm run check:all
```

Дополнительно нужны настоящий macOS smoke файловых диалогов/записи и тест импортированных подключений на disposable сервисах. Для окружения изучи `scripts/test-connections-live.sh`, который создаёт собственные тестовые сервисы. Если часть проверки недоступна, явно отдели passed unit/UI mocks от непроверенного native/network поведения.

## Что предоставить по завершении

1. Изменения отдельно для пункта 3 и пункта 4, список затронутых файлов.
2. Фактические команды проверок и результаты; состояние чужих изменений не выдавать за свою проверенную работу.
3. Доказательство настоящего Open/Save на временном файле и сохранности исходника при отказе записи.
4. Подтверждение миграции workspace без потери SQL/Open Data и отсутствия автоматического запуска SQL.
5. Поддержанные URL-форматы, правила TLS, факт проверки PostgreSQL/ClickHouse и оставшиеся ограничения.
