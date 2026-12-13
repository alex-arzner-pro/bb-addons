# Договор приёмки — `orchestrator`: фоновая оценка `shadow` без регулярного фриза сервера (PLUG-535)

- **Вид работы:** смена поведения (исправление производительности). Нормативный текст обновлён до кода: `docs/specs/orchestrator.md` — ревизия `34.52`, `docs/specs/orchestrator-graph.md` — ревизия `34.52`.
- **Нормативный текст:** `docs/specs/orchestrator.md` §32.5 пп. 1–7 (новый раздел), §28.2 п.1 («Частота фоновых тактов»), §5.6 п.1.1 («Закрытие соединения», «Пакетное чтение»); `docs/specs/orchestrator-graph.md` §28.2 п.1, §32.5.4 пп. 1–2, §32.5.10.
- **ADR:** [ADR-0078](../../adr/0078-orchestrator-shadow-eval-memoization-and-batch-tracker-sync.md) [new].
- **Область кода:**
  - `plugins/bb-plugin-orchestrator/src/workgraph-mode.ts` — `hasStrictWorkGraph` [new];
  - `plugins/bb-plugin-orchestrator/src/service-ticks.ts` [new] — `runFastServiceTick` [new];
  - `plugins/bb-plugin-orchestrator/server.ts` — тик `timersTimer` через `runFastServiceTick` [new]; память `shadowEvalMemo` [new] и `getTrackerStatuses` [new] рядом с `shadowSyncLastChecked` и `getTrackerStatus`; проброс в `pumpRunQueue`, обработчик `cmd === "run-queue"` (`forceShadowEval: true` [new]), `runShadowSync` и `ensureShadowReconcileStarted`;
  - `plugins/bb-plugin-orchestrator/src/workgraph.ts` — `runRunQueue`: выбор `forceKeys`, `shadowEvalStateKey` [new], `mirrorStateHash` [new], пропуск и полная оценка с одной записью `shadow_eval` в конце; новые поля `RunQueueDeps`: `forceShadowEval`, `shadowEvalMemo`, `shadowEvalMinIntervalMs`, `getTrackerStatuses` [new];
  - `plugins/bb-plugin-orchestrator/src/shadow-reconcile.ts` — `readLocalTrackerTaskStatuses` [new], `TrackerStatusBatchFn` [new], `trackerStatusBatchViaCli` [new], параметр `getTrackerStatuses` [new] в `syncShadowTerminalStatuses`.
- **Не менять:** правила оценки и классов orchestrator-graph §32.5.1–§32.5.9 (содержимое `shadow_eval`, `readOnly` гейта, выбор базы), строки `shadow:*` и `task-not-enqueued`, правило молчания `off`, продвижение `strict`-записей, `reconcileTimer` (60 с), `reconcileUpstreamPass` и `trackerTaskStatusCache`, одиночные `readLocalTrackerTaskStatus` и `trackerStatusViaCli` (сигнатуры и результат), разбор ключей и условия CLI-фоллбэка §5.6 п.1.1, схему БД, настройки, события, каталоги i18n.
- **Область тестов:** `plugins/bb-plugin-orchestrator/tests/service-ticks.test.ts` [new]; новые тесты `PLUG-535 (A…) …` [new] в `plugins/bb-plugin-orchestrator/tests/workgraph.test.ts` и `plugins/bb-plugin-orchestrator/tests/shadow-reconcile.test.ts`; регрессия — весь набор `plugins/bb-plugin-orchestrator/tests/*.test.ts`.
- **Вне области:** вынос `git` в отдельный процесс или поток, кэш статусов трекера по времени изменения файла, сторож координатора, ядро BB и другие плагины.

## Контракт изменения

1. **Такты (§32.5 п.1).** `hasStrictWorkGraph(globalMode, projectsMap)` истинно тогда и только тогда, когда `globalMode` равно `"strict"` или в `projectsMap` есть значение `"strict"`. `runFastServiceTick` всегда вызывает `checkTimers` сторожа, `checkTimers` сторожа помощников и `pumpRelease` (в этом порядке), а `pumpRunQueue` — только при `hasStrict()` = `true`. Тело тика `timersTimer` в `plugins/bb-plugin-orchestrator/server.ts` — вызов `runFastServiceTick`; `reconcileTimer` и стартовый проход по-прежнему вызывают `pumpRunQueue()`.
2. **Явный `run-queue` (§32.5 п.2).** Обработчик CLI передаёт `forceShadowEval: true`, `shadowEvalMemo`, `trackerSyncMinIntervalMs: 60_000`, `trackerSyncLastChecked` и `getTrackerStatuses`; при `forceShadowEval: true` (как и без `shadowEvalMemo`) `forceKeys`, оценка и запись `shadow_eval` совпадают с поведением до r34.52.
3. **Фон: `forceKeys` и окно (§32.5 пп. 3–4).** С памятью и без `forceShadowEval` в `forceKeys` попадают только записи с изменившимся ключом состояния или без записи в памяти. При неизменном ключе внутри `shadowEvalMinIntervalMs` (по умолчанию 60 000 мс) не вызываются `evaluateShadowSpecGate`, `resolveTaskRepoContext`, `cmd`, `bbCli` и `updateTask`. После окна оценка полная, а запись делается, только если `shadow_eval` изменился не только в `evaluated_at`. При любой полной оценке — не больше одного `updateTask` на запись за проход.
4. **Пакетное чтение (§32.5 п.5, §5.6 п.1.1).** `readLocalTrackerTaskStatuses` открывает базу не больше одного раза на вызов (ноль раз, если нет валидных ключей), закрывает её в `finally` и возвращает те же статусы, что `readLocalTrackerTaskStatus` по каждому ключу (основной префикс, алиас, `null` для отсутствующего и невалидного ключа). `syncShadowTerminalStatuses` с `getTrackerStatuses` делает ровно один пакетный вызов на непустой отбор и ни одного — на пустой.

## Критерии приёмки (`A1..A7`)

Фикстуры: временная база очереди плагина (как в существующих тестах `workgraph` и `shadow-reconcile`), подставные `cmd`, `bbCli`, `resolveTaskRepoContext` и `getTrackerStatus`/`getTrackerStatuses` со счётчиками вызовов, шпион `updateTask` на хранилище, управляемые часы `now`. Режим проекта — `shadow`, если не сказано иное.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| A1 | **Такт без `strict` не запускает `run-queue` (§32.5 п.1):** `hasStrictWorkGraph("shadow", {})`, `hasStrictWorkGraph("off", { a: "shadow" })` → `false`; `hasStrictWorkGraph("strict", {})`, `hasStrictWorkGraph("shadow", { a: "strict" })` → `true`. `runFastServiceTick` со шпионами: при `hasStrict` → `false` вызваны оба `checkTimers` и `pumpRelease` (по одному разу, в этом порядке), `pumpRunQueue` — 0 раз; при `true` — `pumpRunQueue` ровно 1 раз после `pumpRelease`. Истёкшее объектное переопределение `strict` (`parseWorkGraphProjects` с `until` в прошлом) даёт `false`. Проверка исходника: тело `timersTimer` в `plugins/bb-plugin-orchestrator/server.ts` вызывает `runFastServiceTick` и не вызывает `pumpRunQueue` напрямую | `plugins/bb-plugin-orchestrator/tests/service-ticks.test.ts` [new]: `PLUG-535 (A1) …` [new] | `ok` |
| A2 | **Повторный фоновый проход без смены состояния (§32.5 пп. 3–4):** две shadow-записи — `code/running` с завершённой раздачей кода и `start/queued` (переход в `code`); `runRunQueue` с `shadowEvalMemo`, `trackerSyncMinIntervalMs: 60_000`, `trackerSyncLastChecked`, без `forceShadowEval`. Первый вызов — полная оценка, `shadow_eval` записан у обеих. Второй вызов через 5 с без изменений записи и раздач → `updateTask` 0 раз, `cmd.run` 0 раз, `bbCli.run` 0 раз, `resolveTaskRepoContext` 0 раз, трекер (`getTrackerStatus` и `getTrackerStatuses`) 0 раз; `task_queue.payload` и `updated_at` побайтно как после первого вызова (прежний `evaluated_at`) | `plugins/bb-plugin-orchestrator/tests/workgraph.test.ts`: `PLUG-535 (A2) …` [new] | `ok` |
| A3 | **Окно истекло, содержимое то же (§32.5 п.4):** продолжение A2, третий вызов через 61 с без изменений → гейт вызван по одному разу на запись (`cmd.run` > 0), трекер опрошен по истечении интервала, но `updateTask` 0 раз, потому что `shadow_eval` без `evaluated_at` совпал с сохранённым; четвёртый вызов через 5 с — снова 0 вызовов `cmd`, `bbCli`, трекера и `updateTask` | `plugins/bb-plugin-orchestrator/tests/workgraph.test.ts`: `PLUG-535 (A3) …` [new] | `ok` |
| A4 | **Смена состояния — полная оценка как раньше (§32.5 пп. 3–4):** продолжение A2, через 5 с по отдельности: (а) раздача записи `code` переходит в другой статус или получает новый `result_sha`; (б) меняется `payload.mirror` (следование зеркала); (в) меняется узел записи → на ближайшем вызове у изменённой записи гейт и трекер вызваны (ключ записи в `syncShadowTerminalStatuses` без пропуска по интервалу), `shadow_eval` равен результату того же вызова без памяти (кроме `evaluated_at`), записан одним `updateTask`; у неизменной записи — 0 вызовов. Трекер вернул `done` для изменённой записи → запись закрыта (`shadow:sync`), `would_transition` для неё не вычислен | `plugins/bb-plugin-orchestrator/tests/workgraph.test.ts`: `PLUG-535 (A4) …` [new] | `ok` |
| A5 | **Явный `run-queue` (§32.5 п.2):** после A2 вызов `runRunQueue` с `forceShadowEval: true` и той же памятью через 5 с без изменений → обе записи сверены с трекером без пропуска по интервалу, гейт вызван для каждой, `updateTask` по одному разу на запись со свежим `evaluated_at`; память обновлена, следующий фоновый вызов через 5 с — 0 вызовов `cmd`, `bbCli`, трекера и `updateTask`. Тот же сценарий без `shadowEvalMemo` (прямой вызов без памяти) — каждый вызов делает полную оценку и запись, как до r34.52 | `plugins/bb-plugin-orchestrator/tests/workgraph.test.ts`: `PLUG-535 (A5) …` [new] | `ok` |
| A6 | **Пакетное чтение трекера — не больше одного открытия SQLite на батч (§32.5 п.5, §5.6 п.1.1):** временная база трекера с таблицами `projects`, `tasks`, `task_key_aliases` (как в тесте 19 §5.6 п.8); `readLocalTrackerTaskStatuses` по пяти ключам (основной префикс, алиас, отсутствующий, невалидный, в другом регистре) со счётчиком `opts.openDb` → открытие ровно 1, результат по каждому ключу равен `readLocalTrackerTaskStatus`; только невалидные ключи → 0 открытий. `syncShadowTerminalStatuses` с `getTrackerStatuses` по трём shadow-записям → ровно 1 пакетный вызов с тремя ключами, `getTrackerStatus` 0 раз, закрыты записи с терминальным статусом; пустой отбор (все в пределах интервала) → 0 вызовов. `trackerStatusBatchViaCli` при существующей базе → `cli.run` 0 раз (в том числе для ключа, которого нет в базе); при повреждённой базе → CLI-фоллбэк по ключам батча | `plugins/bb-plugin-orchestrator/tests/shadow-reconcile.test.ts`: `PLUG-535 (A6) …` [new] | `ok` |
| A7 | **Регрессия и гигиена публичного репозитория:** все существующие тесты `shadow-reconcile` и `workgraph*` (включая §32.5.8 и §32.5.9) проходят без изменения проверок; `npm run typecheck` и полный набор тестов плагина (`NODE_ENV=test`) проходят; `spec_review` и ревью кода — `OK`, аудит выкладки — одобрение; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов, трейлеров соавторства | `npm run typecheck` и `npm test` в `plugins/bb-plugin-orchestrator`; `git diff --check`, `gitleaks` (раздел «Как проверять») | код `0`, `0` находок |

После выкладки в основную ветку (не проверка исполнителя): перезагрузить `orchestrator` на стендах и убедиться по профилю сервера, что регулярных остановок event loop раз в 5 с в чистом `shadow` больше нет.

## Новые сущности

- `hasStrictWorkGraph` — чистая проверка «есть хотя бы один `strict`» в `plugins/bb-plugin-orchestrator/src/workgraph-mode.ts`.
- `runFastServiceTick` — тело 5-секундного тика в `plugins/bb-plugin-orchestrator/src/service-ticks.ts`.
- `forceShadowEval`, `shadowEvalMemo`, `shadowEvalMinIntervalMs`, `getTrackerStatuses` — новые необязательные поля `RunQueueDeps`.
- `shadowEvalStateKey`, `mirrorStateHash`, `ShadowEvalMemoEntry` — ключ состояния, хэш `payload` без `shadow_eval` и тип записи памяти в `plugins/bb-plugin-orchestrator/src/workgraph.ts`.
- `readLocalTrackerTaskStatuses`, `trackerStatusBatchViaCli`, `TrackerStatusBatchFn`, `openDb` — пакетное чтение статусов трекера в `plugins/bb-plugin-orchestrator/src/shadow-reconcile.ts`.
- Файлы: `plugins/bb-plugin-orchestrator/src/service-ticks.ts`, `plugins/bb-plugin-orchestrator/tests/service-ticks.test.ts`, `docs/adr/0078-orchestrator-shadow-eval-memoization-and-batch-tracker-sync.md`, `docs/specs/acceptance/PLUG-535.md` (этот договор).

Новых колонок, миграций, настроек, событий, ключей `plugin_meta` и строк i18n задача не добавляет.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
NODE_ENV=test node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/service-ticks.test.ts tests/workgraph.test.ts tests/shadow-reconcile.test.ts
NODE_ENV=test npm test
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: тесты `A1–A6` и все существующие наборы проходят со статусом `ok`; `npm run typecheck`, `git diff --check` и `gitleaks` возвращают код `0`.
