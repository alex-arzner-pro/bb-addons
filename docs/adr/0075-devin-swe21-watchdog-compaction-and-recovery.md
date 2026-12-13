---
title: Вотчдог хода acp-devin под SWE-2.1 и Claude Opus 5.5 — калибровка порога, фаза компакции и защита восстановления от ложного сноса контекста
status: accepted
date: 2026-12-13
updated: 2026-12-13
---

# ADR-0075. Вотчдог хода `acp-devin` под SWE-2.1 и Claude Opus 5.5: порог тишины, фаза компакции и защита восстановления

- **Статус:** принято (решение владельца «делай фикс полноценно», 13.12.2026).
- **Задача:** PLUG-528.
- **Связанные спецификации:** [provider-devin.md §7.1–§7.5, §10](../specs/provider-devin.md#7-фазовый-вотчдог-llm-ответа-и-двухступенчатое-восстановление-сессии) (r1.15), [договор приёмки PLUG-528](../specs/acceptance/PLUG-528.md) [new].
- **Связанные решения:** [ADR-0047](0047-devin-swe-2-1-subagents.md) (SWE-2.1 + `max` для субагентов), [ADR-0073](0073-devin-opus-5-5-subagents.md) (Claude Opus 5.5 из подписки Devin).

## Контекст

Фазовый вотчдог хода и двухступенчатое восстановление сессии (`provider-devin.md` §7) калибровались 15.11.2026 под SWE-2 High: холодный ответ модели (TTFT) около 16 с, порог тишины `BB_DEVIN_LLM_IDLE_MS` по умолчанию 75 000 мс. С переходом субагентов на SWE-2.1 с reasoning `max` (PLUG-438) и на Claude Opus 5.5 (PLUG-524) порог не пересматривался.

Форензика пострадавшего рабочего треда и базы сессий Devin (`sessions.db`, около 4000 нод) показала три независимые причины ложных обрывов:

1. **Порог 75 с убивает живую генерацию.**
   - `devin acp` буферизует аргументы вызова инструмента (`write`, `edit`, `apply_patch`, `exec`) до конца JSON-блока и не шлёт промежуточных `session/update`. Запись файла больше 25 КБ даёт 80–250 с тишины в ACP — вотчдог отправлял `session/cancel` посреди живой записи (в пострадавшем треде — 7 срывов подряд на одной записи скрипта).
   - Холодный TTFT SWE-2.1 (`max`) на контексте 170k–220k токенов у выживших ответов доходил до 67,2–74,73 с, а на холодном `session/load` — до 74,91–75,02 с: ровно столько показали все 10 заклинивших сессий в `sessions.db`.
   - Авто-сжатие контекста внутри `devin acp` (Summarizer на 184k–210k токенов) идёт без чанков вывода. Вендорный мост `0.6.132` в `handleAgentNotification` отбрасывает всё, что не `session/update` (включая `_cognition.ai/compaction`), а множество `TURN_OUTPUT_UPDATE_KINDS` не знает `compaction_update` [new], `compaction_summary_chunk` [new] и `_meta["<ns>/compaction"]`. Поэтому `devinIdleTimer` убивал сессию прямо во время компакции.
2. **Счётчик рециклов хода не сбрасывается.** Локальный `turnRecycleCount` в `runTurn` растёт монотонно весь ход: после Stage-2 перехода в новую сессию и 10 минут нормальной работы первая же заминка давала `3 > MAX_TURN_RECYCLES` и роняла ход в ошибку.
3. **Здоровые сессии попадают в `wedged-sessions.json`.** Обрыв итерации, в которой модель уже выдавала вывод, засчитывался страйком `stallStreak`; один холодный таймаут `session/load` следом давал `streak >= 2`, запись в `wedged-sessions.json` и `session/new` — агент терял всю память сессии. На стенде так ложно снесены 15 сессий.

## Решение

Зависимости не меняются (`@get-bb/plugin-sdk` остаётся `0.6.132`); все правки — в `plugins/bb-plugin-provider-devin/src/devin-dialect.js` и генераторе `plugins/bb-plugin-provider-devin/scripts/vendor-acp-bridge.mjs` с пересборкой `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js`.

### 1. Калибровка таймаутов

| Параметр | Было | Стало |
| --- | --- | --- |
| `getDevinLlmIdleMs()` (`BB_DEVIN_LLM_IDLE_MS`, алиас `BB_DEVIN_TURN_IDLE_MS`) | 75 000 мс | **300 000 мс** (5 мин) |
| `getDevinCompactionMaxMs()` [new] (`BB_DEVIN_COMPACTION_MAX_MS` [new]) | — | **600 000 мс** (10 мин) — потолок фазы активной компакции |
| `getDevinMaxTotalTurnRecycles()` [new] (`BB_DEVIN_MAX_TOTAL_TURN_RECYCLES` [new]) | — | **6** — суммарный потолок рециклов одного хода |
| `MAX_TURN_RECYCLES` | 2 | 2 (теперь — подряд без прогресса) |

Порог 5 мин перекрывает наблюдаемые 80–250 с буферизованной записи с запасом и остаётся на порядок короче потолка открытой работы (`BB_DEVIN_OPEN_WORK_MAX_MS`, 60 мин).

### 2. Фаза компакции как отдельная фаза вотчдога

- Новая чистая функция `inspectDevinCompactionSignal(method, params)` [new] распознаёт сигнал компакции на двух транспортах: top-level уведомление `_<ns>/compaction` (в том числе `_cognition.ai/compaction`) и `session/update` с `compaction_update` [new], `compaction_summary_chunk` [new] или `_meta["<ns>/compaction"]`.
- `handleAgentNotification` проверяет сигнал **до** раннего выхода по `method !== "session/update"` и только для диалекта `devin`. Сигнал своей сессии переключает флаг `devinCompacting` [new], считается прогрессом хода (`devinIterProgress` [new], сброс `stallStreak`) и пересинхронизирует вотчдог.
- `syncDevinTurnWatchdog` становится четырёхфазным: ожидание человека → компакция (`devinCompactionTimer` [new] на `BB_DEVIN_COMPACTION_MAX_MS` [new]) → открытая работа (`devinOpenWorkTimer`) → ожидание модели (`devinIdleTimer`). Зависшая сама по себе компакция по-прежнему ловится — через 10 мин вместо 5.
- Любой обычный вывод хода (`agent_message_chunk` и т. д.) снимает `devinCompacting` [new]: агент вышел из компакции, даже если не прислал `completed`.

### 3. Восстановление: сброс подряд идущих рециклов и защита памяти сессии

- В `runTurn` два счётчика: `turnRecycleCount` (подряд без прогресса, лимит `MAX_TURN_RECYCLES = 2`) и `totalTurnRecycles` [new] (за весь ход, лимит `getDevinMaxTotalTurnRecycles()` [new]).
- Итерация, выдавшая до `session/cancel` хоть один чанк вывода или сигнал компакции (`iterMadeProgress` [new]), обнуляет `turnRecycleCount` перед инкрементом: срыв после живой работы — первый подряд.
- Страйк `noteDevinStallStreak` и запись в `wedged-sessions.json` начисляются **только** итерации без прогресса. Сессия, уже отдавшая вывод, восстанавливается через Stage 1 (`session/load` + `[bb recovery]`) без страйка.
- Бесконечный цикл «1 чанк → зависание» гарантированно останавливается на суммарном потолке с прежним текстом ошибки `"Devin session stream wedged repeatedly; max turn recycles exceeded"`.

## Рассмотренные альтернативы

| Вариант | Почему отклонён |
| --- | --- |
| Только поднять `BB_DEVIN_LLM_IDLE_MS` | Не лечит компакцию дольше порога, несбрасываемый `turnRecycleCount` и ложный снос сессий в `wedged-sessions.json` |
| Отключить вотчдог для SWE-2.1 / Opus 5.5 | Возвращает исходную проблему: бесконечно висящий GetChatMessage без восстановления |
| Порог по модели (таблица TTFT по `modelId`) | Тишина определяется не моделью, а размером буферизуемого вызова и компакцией; таблица потребует постоянной калибровки |
| Патч `TURN_OUTPUT_UPDATE_KINDS` в SDK | Сигналы компакции не являются выводом хода: они сбили бы `turnProducedOutput` и предупреждение «ended without replying»; правка общей части SDK задела бы другие диалекты |
| Обновить `@get-bb/plugin-sdk` | Вне объёма задачи; в доступных версиях моста обработки компакции Devin нет |

## Последствия

- **Плюсы:** живая генерация, длинная запись файла и компакция больше не обрываются; одиночная заминка после Stage-2 не роняет ход; память здоровых сессий не сносится.
- **Минусы:** настоящее зависание GetChatMessage без вывода обнаруживается за 5 мин вместо 75 с, зависшая компакция — за 10 мин. Принято владельцем как цена отсутствия ложных обрывов.
- **Строгое разделение прогресса попытки и вывода хода:** `iterMadeProgress` [new] берётся только из `session.devinIterProgress`, который выставляется до `devinCancelSent` (до-отменный вывод хода или сигнал компакции своей сессии). Хвостовые апдейты после `session/cancel` (в том числе `tool_call_update{status: "cancelled" | "failed"}`) прогрессом не считаются и страйк не скрывают. `turnProducedOutput` выставляется отдельно и только по `session.turnOutputCount > iterOutputBaseline`: сигнал компакции без ответа модели не подавляет предупреждение «The agent ended the turn without replying».
- **Выкладка:** после `release` — перезагрузка `provider-devin` на стенде, очистка ложных записей `wedged-sessions.json`, починка симлинка `~/.local/bin/devin`, сверка соседних инстансов стенда и запись в KB стенда (договор приёмки, P8).
