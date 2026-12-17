# Договор приёмки PLUG-544

`bb-plugin-housekeeping` перестаёт открывать `bb.db` второй копией SQLite (`node:sqlite`) в процессе сервера BB и читает счётчик событий треда через `bb.sdk.threads.events.list`. Контракт: [спецификация housekeeping r14](../housekeeping.md) — §5 п.11, §6.7, §8 «Счётчик событий треда», §11 п.19–21; причина и решение — [ADR-0046, дополнение 2026-12-17](../../adr/0046-housekeeping-policy-layer-over-native-retention.md).

> [!IMPORTANT]
> Закрытие дескриптора `bb.db` второй копией SQLite в процессе сервера снимает POSIX-блокировки (`fcntl`) сервера на `bb.db` и `bb.db-shm` (SQLite «How To Corrupt», §§2.2–2.3) — риск падения сервера по `SIGBUS`. Любая проверка ниже, включая выкладку, сама не открывает `bb.db` ни одним драйвером или утилитой SQLite.

## Область

- Код: `plugins/bb-plugin-housekeeping/src/thread-events.ts`, `src/engine.ts`, `src/modules/threads-delete-archived.ts` (тип `SdkThreadsApi`), `src/modules/report-health.ts` (передача `{ skipNotFound: true }` в `getEventCounts`); при необходимости `src/modules/threads-archive-idle.ts`, `src/modules/giant-thread-summary.ts` и `server.ts` (сверить, что в `HousekeepingEngine` передаётся `bb.sdk.threads` целиком с `events`).
- Тесты: `tests/thread-events.test.ts` (переписывается), `tests/no-direct-bb-db.test.ts` [new], `tests/integration-report.test.ts` (убрать `better-sqlite3` и создание `bb.db`, добавить `events.list` в фейковый `sdk.threads`), тесты модулей §6.2 и §6.7.
- `docs/**` на этапе кода не меняется. `package.json` и `package-lock.json` не меняются: `@get-bb/plugin-sdk@0.6.132` уже содержит `threads.events.list`.

## Критерии приёмки

| # | Критерий | Как проверяется |
|---|---|---|
| H1 | **`node:sqlite` удалён.** В `server.ts` и `src/**/*.ts` плагина 0 вхождений `node:sqlite`, `DatabaseSync` и `better-sqlite3`; класса `SqliteThreadEventReader` нет; строка `bb.db` есть только в `src/modules/report-health.ts` и `src/backup-check.ts` (спека §8, §11 п.19). | статический тест `tests/no-direct-bb-db.test.ts` [new] в `npm test`; ручная сверка поиском по `server.ts` и `src/` |
| H2 | **`SdkThreadEventReader` [new].** Число событий — `0` при пустом массиве `[]` и `rows[0].seq` при непустом ответе из `events.list({ threadId, order: "desc", limit: "1", signal })` (`limit` — строка; неверный `seq` не подменяется нулём, см. H3). Движок создаёт читатель из `deps.sdkThreads`, если `deps.eventReader` не передан; `SdkThreadsApi` получает необязательное поле `events?: SdkThreadEventsLike` [new], где `SdkThreadEventsLike` [new] = `{ list(args): Promise<Array<{ seq: number }>> }`, а конструктор `SdkThreadEventReader(sdkThreads, options?)` принимает `{ events?: SdkThreadEventsLike }` и необязательные `{ concurrency?: number; timeoutMs?: number }` (по умолчанию `EVENT_COUNT_CONCURRENCY = 4` [new] и `EVENT_COUNT_TIMEOUT_MS = 5_000` [new]). Кэш `Map<string, number>` только для успешных значений, `bypassCache: true` идёт в SDK и обновляет кэш, `clearCache()` очищает. `getEventCounts` дедуплицирует вход, держит не больше `concurrency` одновременных вызовов и ставит каждому `AbortSignal.timeout(timeoutMs)` (спека §8, §11 п.20). | unit-тесты `tests/thread-events.test.ts` на поддельном SDK: аргументы вызова, `[]` → 0, кэш и `bypassCache`, дедупликация, пиковое число одновременных вызовов ≤ 4, отклонение зависшего вызова по таймауту (с коротким `timeoutMs` через опции конструктора и проверкой дефолта `5_000`) |
| H3 | **Fail-closed в `threads.archiveIdle`.** Исключение, таймаут, ответ не массив, неверный `seq` или отсутствие `events.list` пробрасываются, не дают 0 и не кэшируются. Ошибка чтения в снимке — проход `status: "error"` без архиваций; ошибка перепроверки `getEventCount(id, { bypassCache: true })` кандидата или потомка, включая «не найден», — кандидат пропускается без `sdk.threads.archive` с причиной в журнале; `skipNotFound` в §6.2 не используется (спека §8, §11 п.21). | unit-тесты `tests/thread-events.test.ts` и `tests/threads-archive-idle.test.ts`: 0 вызовов `archive` при сбое чтения в снимке и в перепроверке |
| H4 | **`report.health` переживает удалённый тред.** `getEventCounts(все треды, { skipNotFound: true })`: тред со структурной ошибкой «не найден» (`isThreadNotFoundError` [new]: `code` `"not_found"` или `"thread_not_found"`, либо `status`/`statusCode` `404`; текст сообщения не разбирается) выпадает из списка гигантов, отчёт `status: "ok"`; любая другая ошибка — `status: "error"`. Размеры `bb.db` и `bb.db-wal` по-прежнему берутся `stat`, без открытия файла (спека §5 п.11, §6.7). | unit-тесты `tests/report-health.test.ts` и `tests/thread-events.test.ts`: «не найден» пропускается только с `skipNotFound: true`, таймаут «не найден» не считается |
| H5 | **Проверки пакета.** В каталоге плагина проходят `npm run typecheck`, `npm test` и `bb plugin build .`; из корня репозитория `NODE_ENV=test bash scripts/check-changed-plugins.sh` завершается с кодом `0`; `git diff --check` чист. | вывод команд в отчёте исполнителя |
| H6 | **Выкладка без потери блокировок.** После выкладки в основную ветку плагин собран и перезагружен (`bb plugin reload housekeeping`), а блокировки сервера на базе не пострадали — шаги ниже. | отчёт выкладки с выводом команд до и после перезагрузки |

## Проверка H6 на машине

Все команды только читают метаданные файлов и таблицу блокировок ядра; `bb.db` они не открывают. Каталог данных BB — `$BB_DATA_DIR`, по умолчанию `$HOME/.bb`; PID — процесс сервера BB на этой машине.

1. До перезагрузки записать inode базы и её разделяемой памяти и блокировки сервера:

   ```sh
   stat -c '%n ino=%i' "${BB_DATA_DIR:-$HOME/.bb}/bb.db" "${BB_DATA_DIR:-$HOME/.bb}/bb.db-shm"
   grep " <PID сервера BB> " /proc/locks
   ```

2. Выполнить `bb plugin reload housekeeping`.
3. Сразу после перезагрузки повторить обе команды шага 1.
4. Прогнать `bb housekeeping report --module report.health --json` и `bb housekeeping report --module threads.archiveIdle --json` и снова повторить команды шага 1.

Проверка пройдена, если одновременно:

- inode `bb.db` и `bb.db-shm` до и после совпадают;
- после шагов 2 и 4 у PID сервера по-прежнему есть строки `POSIX` в `/proc/locks` на inode `bb.db-shm` (поле `MAJ:MIN:INODE`), и набор этих строк не беднее, чем до перезагрузки;
- сервер BB не перезапускался (тот же PID) и отвечает на `bb status`;
- `report.health` завершился `status: "ok"`, а `threads.archiveIdle` проходит критерий боевого включения спеки §10.

> [!NOTE]
> `/proc/locks` показывает только блокировки, взятые в момент чтения; разовая разница в строках `bb.db` из-за текущих транзакций сервера допустима. Пропажа всех строк сервера на `bb.db-shm` после перезагрузки — провал H6 и повод откатить выкладку.
