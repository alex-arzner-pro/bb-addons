# Договор приёмки — voice-stt `0.1.30`: Gemini Live в `worker_threads`, стриминг `MediaRecorder` до 4 МБ, `FFMPEG_TIMEOUT_MS` = 10 с (PLUG-536)

- **Вид работы:** смена поведения. Нормативный текст обновлён до кода.
- **Нормативный текст:** `docs/specs/voice-stt-live.md` §4.3 п. 5, §4.3в (воркер, протокол, жизненный цикл), §6, §8.0 (порог `STREAM_MAX_BLOB_BYTES`, адаптивный троттлинг декода), §9 (тесты PLUG-536 и матрица проверок), §10 п. 9; `docs/specs/voice-stt.md` §5 (бюджет `ffmpeg`).
- **ADR:** [ADR-0063](../../adr/0063-voice-stt-zero-loss-dictation.md), дополнение от 2026-12-13 (PLUG-536).
- **Область кода:**
  - `plugins/bb-plugin-voice-stt/src/live-session-worker.ts` [new] — `WORKER_SOURCE` [new], `WORKER_PROTOCOL_VERSION` [new], `LiveSessionWorkerHost` [new], `WorkerLiveGeminiSession` [new];
  - `plugins/bb-plugin-voice-stt/server.ts` — один `LiveSessionWorkerHost` на экземпляр плагина, `createSession` → `WorkerLiveGeminiSession`, прогрев `warm()` [new] в RPC `liveToken`, `bb.onDispose?.(() => workerHost.dispose())` → `dispose()` [new], реэкспорт `LiveSessionWorkerHost`, `WorkerLiveGeminiSession`, `WORKER_SOURCE` и `WORKER_PROTOCOL_VERSION` [new], шов `__setLiveSessionFactoryForTests` [new];
  - `plugins/bb-plugin-voice-stt/src/live-session.ts` — только экспорт `LIVE_FINISH_POLL_MS` [new] (значение 80), поведение `LiveGeminiSession` не меняется;
  - `plugins/bb-plugin-voice-stt/src/ui/capture.ts` — `STREAM_MAX_BLOB_BYTES` = 4 * 1024 * 1024, `streamDecodeMinIntervalMs` [new] и троттлинг нефинального `decodeOnce(false)`;
  - `plugins/bb-plugin-voice-stt/src/contract.ts` — `FFMPEG_TIMEOUT_MS` = 10_000 (и упоминание «≤4 c» в комментарии `decodeToPcm16` в `src/audio.ts`);
  - `plugins/bb-plugin-voice-stt/package.json` — версия `0.1.29` → `0.1.30`; `plugins/bb-plugin-voice-stt/STATUS.md` — версия и счётчик тестов по фактическому прогону.
- **Не менять:** `src/live-ws.ts` (оркестрация, ротация ключей, финиш, WAV-фоллбэк), `src/gemini-live.ts` и файловый путь `transcribeGeminiLive`, `src/accumulator.ts`, клиентские `src/ui/recorder.ts` и `src/ui/rpc.ts`, защиты ADR-0063 в `capture.ts` (`DECODE_TIMEOUT_MS`, `FLUSH_TOTAL_TIMEOUT_MS`, `STREAM_MAX_DECODE_FAILS`, `hasUndecodedTail()`, `takeRecording()`, `RetryPayload`), существующие тесты `LiveGeminiSession`. Новых npm-зависимостей нет.

## Критерии приёмки (`V1..V8`)

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| V1 | **Полный цикл и паритет (§4.3в, §9):** `WorkerLiveGeminiSession` в настоящем потоке `node:worker_threads` против тестового WS-сервера (`wsUrl` [new]): `open → push → interim → end` даёт интеримы и финал; на одной и той же последовательности серверных кадров отправленные кадры (`setup`, аудио, затем `audioStreamEnd`), интеримы и финал совпадают с `LiveGeminiSession` (сегменты `voiceActivity`, `turnComplete` после `audioStreamEnd`, settle на тишине) | `plugins/bb-plugin-voice-stt/tests/live-session-worker.test.ts` [new] | `ok` |
| V2 | **Буфер, `end`, `cancel` (§4.3в):** `push` до `setupComplete` буферится и уходит по порядку; `push` после `end` игнорируется; `end()` до `open()` легален, повторный `end()` — тот же промис; `cancel()` отклоняет `end()` с `live_session_cancelled`, тестовый сервер видит закрытие сокета, поздние кадры отменённой сессии отброшены | `plugins/bb-plugin-voice-stt/tests/live-session-worker.test.ts` [new] | `ok` |
| V3 | **Сбои и маскировка ключа (§4.3в):** кадр ошибки Gemini → `failure` с `code: null`, класс на главном потоке через `classifyGeminiError` (например, квота → `rate_limited`); короткий `setupTimeoutMs` → `timeout` / `gemini_live_setup_timeout`; закрытие сокета до `setupComplete` → `service_unavailable` / `gemini_live_socket` с `PRE_SETUP_FAILURE_MESSAGE`; синтетический `apiKey` не встречается ни в одном `message` и ни в одной строке лога | `plugins/bb-plugin-voice-stt/tests/live-session-worker.test.ts` [new] | `ok` |
| V4 | **Падение воркера, автовосстановление, один воркер, `dispose` (§4.3в «Жизненный цикл»):** падение воркера посреди сессии (тестовая обёртка над `WORKER_SOURCE` через опцию `source`) → все активные сессии получают ровно один `onFailure` и отклонённый `end()` с `service_unavailable` / `gemini_live_worker_exit` [new], без ключа в тексте; следующая сессия на том же хосте поднимает новый воркер и проходит полный цикл; **обязательный тест запоздалого `exit`:** `error` старого воркера → в `onFailure` немедленно открыта новая сессия на следующем ключе (новый воркер) → затем приходит `exit` старого воркера — новая сессия НЕ получает `onFailure`, её `end()` не отклонён, полный цикл проходит (обработчики `error` / `exit` / `messageerror` привязаны к экземпляру: `if (this.worker !== w) return;`); на `error` и `messageerror` хост отвязывает воркер (`this.worker = null`) и вызывает `void w.terminate()` — старый воркер остановлен, лог `live-worker: exited` ровно один раз; две сессии подряд и повторный `warm()` не создают второй воркер; `dispose()` останавливает воркер `terminate()`, `open()` после него сразу даёт `gemini_live_worker_exit`; `vitest` завершается без висящих хендлов. На уровне `server.ts`: RPC `liveToken` прогревает воркер (лог `live-worker: started`), регистрация `bb.onDispose?.(() => workerHost.dispose())` останавливает его (лог `live-worker: disposed`), мок `bb` без `onDispose` загрузку не ломает; тест P9 PLUG-491 проходит через `__setLiveSessionFactoryForTests` [new] без ослабления проверок | `plugins/bb-plugin-voice-stt/tests/live-session-worker.test.ts` [new], `plugins/bb-plugin-voice-stt/tests/server-fallback-retry.test.ts` | `ok` |
| V5 | **Воркер из собранного бандла (§4.3в «Запуск воркера», §9):** после `bb plugin build .` тест импортирует `dist/server.js`, берёт из него `LiveSessionWorkerHost`, `WorkerLiveGeminiSession` и `WORKER_SOURCE` и проходит полный цикл сессии; отдельных файлов воркера в `dist/` не требуется. Без `VOICE_STT_REQUIRE_DIST` тест пропускается, если `dist/server.js` нет **или сборка устарела** (нет одного из экспортов `LiveSessionWorkerHost` / `WorkerLiveGeminiSession` / `WORKER_SOURCE` / `WORKER_PROTOCOL_VERSION` [new] либо `WORKER_PROTOCOL_VERSION` сборки не совпадает с исходником) — `npm test` со старым `dist/` не падает до сборки; с `VOICE_STT_REQUIRE_DIST=1` [new] отсутствие или устаревание сборки — строгий провал, и после свежей сборки тест не пропущен | `plugins/bb-plugin-voice-stt/tests/live-session-worker-dist.test.ts` [new] | `1 passed`, `0 skipped` |
| V6 | **Порог `STREAM_MAX_BLOB_BYTES` = 4 МБ (§8.0):** `STREAM_MAX_BLOB_BYTES === 4 * 1024 * 1024`; поток с `owned` 600 КБ, 1.5 МБ и 3 МБ не уходит в `fallback`; превышение 4 МБ переводит в файловый `fallback`, все куски остаются в `owned` и уходят файлом | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts` или `plugins/bb-plugin-voice-stt/tests/capture-throttle.test.ts` [new] | `ok` |
| V7 | **Адаптивный троттлинг декода (§8.0):** `streamDecodeMinIntervalMs` [new] = 0 при `512 * 1024 − 1`, 1 000 при `512 * 1024` и `1536 * 1024`, 2 000 при `1536 * 1024 + 1`; на фейковых таймерах старты нефинальных декодов соблюдают интервалы 400 мс / 1 000 мс / 2 000 мс по зонам, куски из окна докодирует отложенный таймер; `flushStream()` внутри окна сразу запускает `decodeOnce(true)` и докодирует хвост (`hasUndecodedTail() === false`); **инвариант flush:** таймер троттлинга очищен в самом начале `flushStream()` до `requestData()`, пока активен flush (`streamFlushing` [new]) таймер не взводится повторно и ни один нефинальный декод по таймеру не стартует; после `startRecorder()`, `stop()` и `discardRecorder()` (через `park()`) таймер очищен и декод не стартует, колбэк таймера прежнего `mr` после тёплого `park()` → `startRecorder("warm stream")` декод не запускает (`this.mr !== mr`); существующие тесты ADR-0063 в `capture-flush.test.ts` (P3, P4, P11 PLUG-491 и тест порядка `decodeDirty`) зелёные без ослабления | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts` или `plugins/bb-plugin-voice-stt/tests/capture-throttle.test.ts` [new] | `ok` |
| V8 | **`FFMPEG_TIMEOUT_MS`, версия, полный прогон, гигиена (voice-stt.md §5, voice-stt-live.md §9):** `FFMPEG_TIMEOUT_MS === 10_000`; версия `0.1.30` в `package.json`; `npm test`, `npm run typecheck`, `bb plugin build .` в каталоге плагина и `NODE_ENV=test bash scripts/check-changed-plugins.sh` из корня — код `0`, `git status` после них чист; в документах, коде, тестах и сообщениях коммитов нет домашних путей, имён хостов и инстансов, реальных идентификаторов тредов, проектов и окружений, имён пользователей, ключей и трейлеров соавторства | `plugins/bb-plugin-voice-stt/tests/contract.test.ts`; команды раздела «Как проверять» | код `0` |

После выкладки в основную ветку (не проверка исполнителя): основной чекаут обновлён, плагин `voice-stt` пересобран и перезагружен на стенде, `bb plugin list` показывает `running`, в логе сервера при первом `liveToken` есть `live-worker: started`; ручная проверка телефона — `docs/specs/voice-stt-live.md` §10 п. 9; отчёт архитектору.

Смотрит ревьюер: нет удалённых или ослабленных `expect` в `git diff origin/main -- 'plugins/bb-plugin-voice-stt/tests/*'`; `src/live-ws.ts` не изменён; константы финиша, `AUDIO_STREAM_END_MESSAGE` и `PRE_SETUP_FAILURE_MESSAGE` подставлены в `WORKER_SOURCE` из TypeScript-модулей, а не скопированы литералами.

## Новые сущности

- Документы: `docs/specs/acceptance/PLUG-536.md` [new] (этот договор); дополнение от 2026-12-13 к `docs/adr/0063-voice-stt-zero-loss-dictation.md`.
- Код и тесты — полный список в `docs/specs/voice-stt-live.md`, раздел «Новые сущности / New Entities», блок PLUG-536.

## Как проверять

Из `plugins/bb-plugin-voice-stt`:

```text
npm test
npm run typecheck
bb plugin build .
VOICE_STT_REQUIRE_DIST=1 npx vitest run tests/live-session-worker-dist.test.ts
```

Из корня репозитория:

```text
NODE_ENV=test bash scripts/check-changed-plugins.sh
git status --short
```

Ожидание: все команды возвращают код `0`; тесты `V1–V7` и все существующие наборы проходят, тест из сборки не пропущен; `git status --short` пуст.
