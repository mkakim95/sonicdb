# SonicDB: минимальные настройки удобства — Implementation Plan

> **Для модели-исполнителя:** реализуй только пункт 6 из этого документа, по этапам E1–E5. Используй навык `executing-plans`, если он доступен. Отмечай выполненные шаги. Сначала прочитай актуальные инструкции проекта и перечисленные исходники; сохраняй чужие незакоммиченные изменения.

**Goal:** дать пользователю компактные настройки темы, размера шрифта SQL, переноса строк и размера страницы Open Data, сохранив существующую настройку предупреждения о долгой транзакции.

**Architecture:** единое реактивное состояние настроек с проверкой значений и сохранением в localStorage. CSS-переменные управляют цветами; отдельный CodeMirror Compartment — оформлением редактора. Table browser читает размер страницы при создании новой вкладки. Все изменения применяются сразу.

**Tech Stack:** Vue 3, TypeScript, CodeMirror 6, CSS custom properties, Tauri 2, Vitest, Playwright/WebKit. Новые зависимости и изменения Rust для этой задачи не требуются.

**Spec:** разделы ниже являются заданием на реализацию. Сохрани ограничения [ADR-007: SQL Editor](../../architecture/ADR/ADR-007-editor.md), [ADR-005: Session Model](../../architecture/ADR/ADR-005-session-model.md), совместимость с [пунктами 1–2](./2026-09-25-edit-conflicts-and-workspace-restore.md), [пунктами 3–4](./2026-09-25-sql-files-and-connection-url.md) и [пунктом 5](./2026-09-25-postgres-clickhouse-autocompletion.md).

**Исходная точка анализа:** 25 сентября 2026, HEAD `fc916d3` и текущая рабочая копия. Есть незакоммиченные изменения автодополнения, включая `src/App.vue` и `src/editor/config.ts`. Перед реализацией перечитай эти файлы. Это анализ исходников; тесты приложения при подготовке документа не запускались.

## Общие ограничения

- Проект находится в разработке, пользователей пока нет. Реализуй один текущий формат настроек без миграций, версий схемы и поддержки старых форматов. Старые локальные значения настроек переносить не требуется.
- Добавь четыре настройки и сохрани пятую существующую. Один небольшой диалог Settings, без отдельных страниц и дерева категорий.
- Настройки глобальны для приложения, одинаковы для PostgreSQL и ClickHouse. Не сохраняй их отдельно в профилях подключений или SQL-файлах.
- Смена настроек не выполняет SQL, не перечитывает результаты или metadata, не подключается к серверу и не меняет транзакцию.
- Сохрани SQL, undo/redo, selection priority, Run/Run All, выделение выполненного запроса, ошибки, dirty-флаги файлов и pending edits таблиц.
- Существующее сохранение размеров панелей через `sonicdb:workbench-layout:v1` остаётся самостоятельным. Reset settings не сбрасывает layout и workspace.
- Не добавляй настройку сочетаний клавиш, семейства шрифта, плотности таблицы, tab width, форматтера, автосохранения, query timeout, лимитов result store, AI или телеметрии.
- Не меняй TLS/SSH/пароли, хранение подключений, Rust result store, виртуализацию grid и движок транзакций.
- Commit, push, PR и сборка релиза не входят в задание.

## Что уже есть

| Участок | Текущее поведение | Что изменить |
|---|---|---|
| `src/App.vue` | Inline Settings содержит только transaction warning; чтение/запись localStorage без защиты от исключений | Компактный компонент Settings и общий store |
| `src/style.css` | Тёмная палитра, `color-scheme: dark`, семантические переменные и несколько жёстко заданных цветов | Добавить светлую палитру, проверить все состояния интерфейса |
| `src/editor/config.ts` | CodeMirror theme с `dark: true`, шрифт 13 px; отдельный compartment для SQL language | Добавить независимое управление appearance |
| `src/components/SqlEditor.vue` | Один EditorView, переключение сохранённых EditorState вкладок и reconfigure SQL language | Применять актуальный appearance также при активации вкладки |
| `src/queries/paging.ts` | `PAGE_SIZES = [100, 500, 1000, 5000]`, default 500 | Переиспользовать разрешённые значения |
| `src/queries/useTableBrowser.ts` | `openTableRows` создаёт страницу через `newPage(source)` | Передавать актуальный пользовательский default при создании |
| `src/queries/status.ts` | `warnAfterSeconds`, default 60 секунд | Сохранить существующую нормализацию и семантику |
| `src/editor/useWorkbenchLayout.ts` | Уже сохраняет ширину sidebar и высоту results | Не добавлять дублирующие настройки |

## Review Focus

1. Повреждённый localStorage или запрет записи не должны мешать запуску и выполнению запросов. Проверки E1/E5.
2. Тема и шрифт не должны пересоздавать редактор или терять историю неактивных вкладок. Проверки E3/E5.
3. Новый default page size не должен менять восстановленную страницу, её offset и SQL. Проверки E4/E5.
4. Светлая тема должна сохранять видимость selection, ошибок, pending edits и всех popup, включая native select в WebKit. Проверки E2/E5.
5. System theme должна реагировать на ОС, а явно выбранная Light/Dark — оставаться неизменной. Проверки E2/E5.

---

## 6. Требуемое поведение

### 6.1. Состав настроек

UI остаётся на английском, как существующее приложение.

| Label | Значения | Default | Область действия |
|---|---|---|---|
| Theme | Dark / Light / System | **Dark** | Весь webview приложения |
| SQL font size | Целые 11–20 px | **13 px** | SQL editor и его gutter |
| Wrap long lines | On / Off | **Off** | Визуальный перенос SQL |
| Default page size | 100 / 500 / 1000 / 5000 | **500** | Новые вкладки Open Data |
| Warn about open transactions after | Секунды, существующие правила | **60** | Существующий transaction warning |

- Dark по умолчанию сохраняет нынешний вид приложения. При выборе System используй `prefers-color-scheme`; при отсутствии API — Dark.
- Перенос строк не вставляет символы `\n` в документ и не меняет сохранённый `.sql`. При выключенном переносе длинные строки доступны через горизонтальный scroll.
- Размер шрифта не меняет общий `body`, grid, `ROW_HEIGHT` или высоту строк результатов. Сохрани нынешнее monospace family и line-height; tooltip должен оставаться читаемым.
- Default page size не является лимитом обычного SQL Run и не меняет лимиты хранения результатов в Rust.
- Под полем страницы покажи: `Applies to new Open Data tabs.`
- Для transaction warning сохрани `Math.floor(Number(raw))`: конечное значение >= 1 принимается; иначе 60. Например, `1.9` → `1`, `0`, `-5`, `abc` → `60`. Не вводи новый верхний предел.

### 6.2. Диалог и применение

- Существующие входы Settings в footer и Transaction settings… в Tx menu открывают один диалог.
- Внутри — небольшие группы Appearance, Editor, Data, Transactions; одна колонка, без поиска и навигационного sidebar.
- Theme, font size и page size — select; wrapping — checkbox; warning — number input с прежним accessible label `Transaction warning seconds`.
- Select/checkbox применяются сразу. Warning нормализуется при change/blur, включая закрытие диалога после редактирования поля.
- `Done` и Escape закрывают диалог; изменения уже применены. Не добавляй кнопку Cancel с неясной семантикой отката.
- Кнопка `Reset settings` немедленно возвращает только эти пять значений к default и сохраняет их. Краткий текст рядом поясняет: `Resets only the settings shown here.`
- Сохрани native dialog focus trap, accessible labels, keyboard navigation и возврат фокуса на элемент, открывший окно. Проверь минимальный размер окна 900×600; содержимое доступно со scroll, если требуется.
- Ошибка сохранения показывается спокойным сообщением внутри Settings: `Settings could not be saved. Changes apply for this session.` При следующем успешном сохранении сообщение исчезает.

### 6.3. Хранение

Единый ключ: `sonicdb.preferences`. Обычный JSON-объект без поля версии и без версии в имени ключа:

```json
{
  "theme": "dark",
  "editorFontSize": 13,
  "editorLineWrapping": false,
  "defaultPageSize": 500,
  "transactionWarningSeconds": 60
}
```

- Используй явные TypeScript types, defaults и чистую нормализацию. Не приводи произвольные строки к CSS или boolean.
- Theme — только три перечисленных значения; font size — целое число 11–20; page size — элемент `PAGE_SIZES`; wrapping — boolean. Недопустимое/отсутствующее поле получает свой default, остальные валидные поля сохраняются. Неизвестные поля игнорируются.
- В сохранённом JSON warning должен быть числом. Ввод из UI нормализуй существующим `warnAfterSeconds`; неверный тип JSON получает default.
- Читай и записывай только `sonicdb.preferences`. Удали из кода чтение и запись `transaction-warning-seconds`; оставшееся старое значение в localStorage игнорируется. Если нового ключа нет, используются defaults, включая warning 60 секунд. Не добавляй перенос данных, fallback на старый ключ или код его очистки.
- Все обращения к storage, включая получение `window.localStorage`, JSON parsing и запись, защищены от исключений. Ошибка не препятствует запуску; применённые настройки остаются в памяти.
- При отсутствующем ключе, повреждённом JSON или значении, которое не является объектом настроек (например, `null` или массив), используй defaults. Проверки полей достаточно; отдельные состояния совместимости и сообщения о неподдерживаемом формате не нужны.
- Изменение настройки/Reset сохраняет полный текущий объект в `sonicdb.preferences`. Не используй `localStorage.clear()` и не удаляй workspace/layout/connections.
- Загружай настройки один раз до mount приложения; не допускай разных временных defaults в App и редакторе. Выбранное `system` сохраняется именно как `system`, а не как вычисленное `dark`/`light`.

### 6.4. Тема

- До отображения основного UI примени вычисленную тему к корневому элементу, например `data-theme="dark|light"`, и соответствующий `color-scheme`.
- Сохрани нынешнюю тёмную палитру. Для светлой задай все используемые семантические tokens: surfaces, border, text/secondary/muted, accent, selection, active line, syntax, danger, shadow.
- Пройди редактор, sidebar, toolbar, grid, pager, Settings, connection dialogs, SQL search, autocomplete, context menus, пустые/disabled/error/loading состояния.
- Заменяй жёстко заданные цвета, мешающие двум темам, семантическими переменными. Особенно проверь `.cell-editor`, изменённые ячейки, добавленные/удалённые строки, execution/error highlights, backdrop и destructive buttons. Не перекрашивай все SVG и брендовые иконки механически.
- Не полагайся только на цвет для ошибок и pending edits; сохрани существующие маркеры/текст. Обычный текст должен сохранять контраст не ниже 4.5:1, границы важных контролов и focus indicator — 3:1.
- Media-query listener обновляет вычисленную тему при System; при Light/Dark события ОС ничего не меняют. Не накапливай listeners при открытии Settings; предусмотрены cleanup и fallback без matchMedia.
- Не меняй тему нативных системных file dialogs отдельной backend-интеграцией. Основной объём здесь — webview приложения.

### 6.5. SQL editor и вкладки

- Создай отдельный `editorAppearance` Compartment, независимый от `sqlLanguage`. Внутри — CodeMirror theme с корректным `{ dark: resolvedTheme === "dark" }` и `EditorView.lineWrapping` либо пустой extension.
- Убери жёсткий fontSize 13 px в пользу проверенного значения/CSS variable. Проверь selection selectors: существующие `.cm-dark` нельзя считать универсальными для Light.
- Изменения применяются через `reconfigure` существующего EditorView, без создания нового EditorState из SQL. Если меняется геометрия, используй `requestMeasure` при необходимости.
- Новые вкладки создаются с appearance compartment; после восстановления/активации вкладки применяй текущие настройки. Сохранённый EditorState не должен возвращать старую тему или wrapping.
- Изменения appearance не считаются изменением SQL и не добавляются в document undo history. Не теряются selection, history, error/execution decorations и привязка к файлу. Курсор остаётся доступным; при wrapping допускается естественный перерасчёт scroll из-за новой геометрии.
- Theme/font/wrapping не должны заново запускать загрузку completion metadata. Сохрани изменения пункта 5 и существующий language compartment.

### 6.6. Новые страницы Open Data

- Передавай в table browser getter актуального `defaultPageSize`; не захватывай число только при первом создании composable.
- В `openTableRows` используй `newPage(source, currentDefaultPageSize)`. Это действует также для перехода по FK, когда он создаёт новую вкладку через тот же путь.
- Уже открытые вкладки сохраняют собственный размер страницы. Их ручной pager продолжает работать независимо от глобального default.
- Восстановленные вкладки сохраняют size, offset, фильтры, сортировку и SQL из snapshot. Глобальный default не должен переписывать корректное сохранённое состояние.
- Изменение настройки само по себе не вызывает Run, COUNT, pagination или сетевой запрос. Если navigation переиспользует существующую вкладку, её page size также не меняется.

---

## Этапы реализации

### E1. Проверяемые настройки и сохранение

**Создать:** `src/settings/preferences.ts`, `src/settings/usePreferences.ts`, `tests/preferences.test.ts`, `tests/use-preferences.test.ts`.

**Изменить:** `src/main.ts`, интеграцию настроек в `src/App.vue`. Переиспользовать `src/queries/status.ts` и `src/queries/paging.ts`.

**Интерфейсы:** `ThemePreference = "dark" | "light" | "system"`; `Preferences` с полями из JSON; чистая функция нормализации входных данных в `Preferences`; store с readonly reactive values, `update(patch)`, `reset()`, статусом сохранения. Bootstrap и App получают один экземпляр; storage инъецируется для тестов. Не создавай универсальный settings framework.

- [x] Напиши тесты defaults, проверки каждого поля, частично валидного объекта, повреждённого JSON, `null` и массива; запусти и подтверди ожидаемые падения.
- [x] Проверь нормализацию warning из UI: 30 → 30, 1.9 → 1, invalid → 60. Проверь, что при отсутствии `sonicdb.preferences` используются defaults даже при наличии старого `transaction-warning-seconds`.
- [x] Реализуй нормализацию, store, загрузку до mount и сохранение. Добавь тесты исключений getItem/setItem/доступа к storage, работы в памяти, повторной успешной записи и ограниченного Reset.
- [x] Подключи warning к store, убери дублирующее состояние/запись из App. Проверь прежние transaction warning semantics без изменения session logic.
- [x] Запусти `npm run test -- tests/preferences.test.ts tests/use-preferences.test.ts tests/query-status.test.ts`.

**Результат:** один источник настроек и один текущий формат хранения; storage failure не ломает приложение.

### E2. Диалог и две темы

**Создать:** `src/components/SettingsDialog.vue`, `src/settings/theme.ts`, `tests/ui/settings.spec.ts`.

**Изменить:** `src/App.vue`, `src/main.ts`, `src/style.css`; тесты store/theme при необходимости.

**Интерфейсы:** SettingsDialog использует store E1 и предоставляет открытие существующим действиям App. Theme binding выдаёт reactive `resolvedTheme: "dark" | "light"`, применяет root attributes и возвращает cleanup.

- [x] Добавь UI-проверки открытия из обоих входов, controls/defaults, сохранения после reload, Done/Escape и возврата focus; сначала подтверди ожидаемые падения.
- [x] Вынеси существующий диалог в компонент, добавь четыре controls, Reset и сообщение о невозможности сохранения; сохрани transaction warning label.
- [x] Добавь Light tokens и переключение Dark/Light/System до видимого mount. Проверь System через эмуляцию media в Playwright: ОС меняется → тема меняется; explicit Dark/Light → остаётся.
- [x] Проверь и исправь hardcoded colors в перечисленных состояниях. Не ломай имеющийся workaround монтирования native select в QueryControls для WebKit.
- [x] Проверь отсутствие накопления media listeners и обновления после dispose; отсутствие matchMedia даёт Dark для System.
- [x] Запусти `npm run test:ui -- tests/ui/settings.spec.ts tests/ui/query-sessions.spec.ts`.

**Результат:** компактные Settings, читаемые обе темы, совместимость существующих Tx actions.

### E3. Размер SQL-шрифта и wrapping без потери состояния

**Изменить:** `src/editor/config.ts`, `src/components/SqlEditor.vue`, wiring в `src/App.vue`, `src/style.css`.

**Создать:** `tests/editor-appearance.test.ts`. **Дополнить:** `tests/ui/settings.spec.ts`.

**Интерфейсы:** `editorAppearance` Compartment и builder для `{ resolvedTheme, fontSize, lineWrapping }`; SqlEditor получает актуальные appearance values независимо от engine/completion.

- [x] Добавь тесты reconfigure с сохранением документа, selection и undo; переключения inactive tab после изменения настроек; отсутствия document-change/dirty события.
- [x] Встрой compartment в создание состояний. Применяй appearance при смене настройки, создании, восстановлении и активации вкладки, не пересоздавая EditorView.
- [x] Проверь длинный SQL: 11/13/20 px, wrap on/off, gutter, selection мышью, error/execution marks. Текст при сохранении файла должен быть идентичен исходному.
- [x] Проверь, что SQL language остаётся PostgreSQL/ClickHouse соответственно, undo/redo работает, а изменение appearance не вызывает catalog/result запросы. Используй имеющиеся mocks/spies.
- [x] Запусти `npm run test -- tests/editor-appearance.test.ts` и `npm run test:ui -- tests/ui/settings.spec.ts tests/ui/editor-mouse-selection.spec.ts tests/ui/autocompletion.spec.ts tests/ui/sql-files.spec.ts`.

**Результат:** настройки редактора применяются сразу ко всем вкладкам при их показе, без изменения SQL и состояния работы.

### E4. Размер страницы по умолчанию

**Изменить:** `src/queries/useTableBrowser.ts`, wiring в `src/App.vue`.

**Дополнить:** `tests/use-table-browser.test.ts`, `tests/ui/settings.spec.ts`, при необходимости `tests/ui/table-pager.spec.ts`.

**Интерфейсы:** option `defaultPageSize: () => number` читает валидированное значение store; существующий `newPage(source, size)` остаётся источником PageState.

- [x] Добавь тест: новый default 1000 используется для следующего Open Data; открытая ранее вкладка остаётся 500. Второе изменение default также учитывается без пересоздания composable.
- [x] Добавь тест восстановления snapshot с size 100, ненулевым offset и фильтром при default 1000: snapshot не изменяется.
- [x] Подключи getter только к созданию новых страниц; проверь PostgreSQL, ClickHouse и новую вкладку FK navigation по общему пути.
- [x] Проверь отсутствие запросов при изменении setting и работу ручного pager независимо от default.
- [x] Запусти `npm run test -- tests/paging.test.ts tests/use-table-browser.test.ts tests/table-tab-snapshot.test.ts` и `npm run test:ui -- tests/ui/settings.spec.ts tests/ui/table-pager.spec.ts tests/ui/workspace-restore.spec.ts`.

**Результат:** удобный default новых страниц без изменения существующей работы пользователя.

### E5. Итоговая приёмка

**Проверить:** затронутые исходники и тесты выше; `tests/ui/query-sessions.spec.ts`, `tests/ui/workbench.spec.ts`, `tests/ui/data-editing.spec.ts`.

- [x] Обнови существующие UI-тесты warning: сохранение, reload и повреждённые значения проверяются через `sonicdb.preferences`. Удали ожидания чтения/записи старого ключа.
- [x] Проверь Reset: defaults восстановлены, workspace, SQL files, подключения, layout, открытые результаты и транзакции сохранены; текущие Open Data pages не меняются.
- [x] Проверь Light и Dark в WebKit: выделение SQL мышью, popup completion, native select, active/inactive/disabled controls, errors, pending edits, grid cell editor, добавленные/удалённые строки. Сделай screenshots и просмотри их, одного DOM assertion недостаточно.
- [x] Проверь cold start с сохранённой Light: первый видимый основной UI уже светлый. Reload сохраняет все пять настроек; приложение работает при недоступном storage.
- [x] Выполни `npm run check`, затем `npm run test:ui -- tests/ui/settings.spec.ts tests/ui/query-sessions.spec.ts tests/ui/workbench.spec.ts tests/ui/editor-mouse-selection.spec.ts tests/ui/table-pager.spec.ts tests/ui/data-editing.spec.ts tests/ui/autocompletion.spec.ts tests/ui/sql-files.spec.ts tests/ui/workspace-restore.spec.ts`. Не повторяй уже пройденные проверки без новых изменений, влияющих на них.
- [ ] При доступном desktop runtime проверь один запуск Tauri: сохранение после перезапуска, theme, settings focus и editor wrapping. Если недоступен — явно укажи ограничение, не выдавай browser mocks за native проверку.
- [x] В финальном отчёте перечисли изменения, defaults, выполненные команды и оставшиеся ограничения. Не заявляй live DB verification, если её не выполнял.

## Критерии готовности

- [x] Settings содержит ровно четыре новые настройки и существующий warning; ими можно пользоваться с клавиатуры.
- [x] Light/Dark/System покрывают основной UI и popup; System следует ОС только когда выбран.
- [x] SQL font size и wrapping применяются без потери текста, undo, selection, ошибок и file state.
- [x] Новые Open Data tabs используют выбранный default, открытые/восстановленные сохраняют своё состояние.
- [x] Настройки переживают reload/перезапуск через `sonicdb.preferences`; ошибки storage обработаны. Миграции и версионирование отсутствуют.
- [x] Reset меняет только пять preferences; изменение настроек не запускает SQL и metadata.
- [x] Целевые тесты и сборка прошли; визуальная проверка выполнена, ограничения среды описаны честно.
