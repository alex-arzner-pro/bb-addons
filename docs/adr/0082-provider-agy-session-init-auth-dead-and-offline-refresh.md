---
title: ADR-0082 — Перехват auth-dead при старте и пробуждении сессии и защита от ложного auth_required при сетевом сбое обновления OAuth-токена в provider-agy
status: accepted
updated: 2026-12-16
---

# ADR-0082: Перехват `auth-dead` при старте и пробуждении сессии и защита от ложного `auth_required` при сетевом сбое обновления OAuth-токена в `provider-agy`

- **Статус:** Принято
- **Обновлено:** 2026-12-16
- **Связанные спецификации:** [docs/specs/provider-agy-acp.md §2.3 п. 18, §3, §7](../specs/provider-agy-acp.md) (ревизия 33), [docs/specs/provider-agy-recovery.md §2](../specs/provider-agy-recovery.md) (ревизия 13)

## Контекст

При разборе боевого инцидента 16.12.2026 на долгоживущем треде `bb-plugin-provider-agy` (`MacBook Pro M5`) выявлены два взаимосвязанных дефекта обработки `Authentication required` (`auth_required`) в `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`:

1. **Пропуск `auth-dead` на старте и пробуждении сессии (`thread/start`, `thread/resume`, внутренние старты).**
   - Во время активного хода (`session/prompt` / `turn/start`) `classifyRotationCause` и `onProviderErrorDelta` проверяли `isAuthDead(errorText)`, парковали потерявший вход аккаунт (`parkedReason: "auth-dead"`, 24 ч `AGY_INELIGIBLE_COOLDOWN_MS`, под защитой `checkIneligibleBreaker`) и переводили тред на старший свободный аккаунт пула.
   - Однако реальный `agy acp` проверяет и обновляет OAuth-токен при **загрузке или создании сессии** (`session/load` / `session/new`, `boot.go:103: Silent sign-in failed; session requests fail with auth_required until the client signs in.`), возвращая JSON-RPC ошибку `-32000 Authentication required` на этапе `thread/resume` или `thread/start`.
   - Классификатор `internalRefusalCauseOf` проверял только `validation-required`, `tos-disabled` и `ineligible`, пропуская `isAuthDead`. В результате при реальном слёте входа у закреплённого резервного аккаунта тред **не ротировался** на старшие живые аккаунты пула (`priority: 4`, `priority: 3`), оставался навечно привязан к мёртвому аккаунту, а наружу пролетала сформированная `experimental_acpProviderBridge` строка с нерабочей командой запуска шима (`.../bb .../acp-shim.mjs acp --gemini-dir ... --login`).

2. **Ложный `auth_required` у `agy acp` при обрыве сети или DNS во время обновления часового access-токена.**
   - Когда часовой access-токен в `antigravity-oauth-token` истёк, а на хосте временно недоступна сеть или DNS (`Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host`), `agy` пишет в `<geminiDir>/antigravity-cli/log/acp-server-*-<pid>.log`:
     - `browser.go:402] token refresh failed due to network error: ...`
     - `keyring.go:71] keyringAuth: token validation failed due to network error (token may still be valid): ...`
     но на проводе ACP всё равно отвечает тем же `-32000 Authentication required`.
   - Слепая трактовка такого ответа как `auth-dead` привела бы к ложной 24-часовой парковке здорового аккаунта и безвозвратному сбросу истории разговора (`session/replaced`, `contextLost: true`) при каждом пробуждении ноутбука без Wi-Fi, а на фоновых пингах `[orchestrator:keepalive]` рисовала красную ошибку `Command turn.submit failed` в таймлайне чата.

## Решения

1. **Точная корреляция PID ребёнка `agy acp` и распознавание сетевого сбоя рефреша OAuth-токена.**
   - В `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` событие `prompt-result` дополняется полем `childPid`, а при `msg.error` на `session/new`, `session/load` и `session/resume` эмитится side-channel событие `session-init-error` [new] с `childPid` и текстом ошибки (до переписывания текста ошибки generic-мостом).
   - В `plugins/bb-plugin-provider-agy/src/accounts.ts` вводятся предикат `isAuthRefreshNetworkError(message)` [new] и читатель хвоста лога `recentAgyAuthNetworkError(geminiDir, { childPid, nowMs, maxAgeMs })` [new]:
     - если на диске существует `acp-server-*-<childPid>.log`, проверяются последние 24 КиБ **только этого файла**, исключая ложное маскирование реального `invalid_grant` более ранним офлайн-логом соседнего процесса на том же аккаунте;
     - при отсутствии PID-файла проверяются до двух свежих `acp-server-*.log` за последние 30 с.

2. **Поведение при сетевом сбое обновления OAuth-токена (`sessionAuthRefreshNetworkError !== null`).**
   - Аккаунт **никогда не паркуется и не охлаждается**, ротация на соседний аккаунт и `session/replaced` **не запускаются**, привязка `providerThreadId → accountLabel` сохраняется.
   - На внешнем `thread/resume` обёртка фиксирует `session.offlineResumeError` и возвращает `{ providerThreadId, sessionRestorable: true }`, откладывая решение до поступления `turn/start`:
     - если следующий ход — служебный пинг `[orchestrator:keepalive]`, он тихо закрывается на месте через `skipKeepaliveOnOfflineAuth` [new] (`provider.warning` + `turn.boundary (status: "completed")`) без красной ошибки в чате, а сессия выгружается из памяти с сохранением `threads-state.json`, чтобы при возврате сети возобновить ту же беседу;
     - если следующий ход — реальное сообщение пользователя, обёртка немедленно повторяет внутренний `thread/resume` (прозрачно продолжая диалог, если сеть уже поднялась) либо отвечает честной сетевой ошибкой без упоминания `acp-shim.mjs --login`.
   - Та же защита применяется при офлайн-сбое рефреша токена посреди уже открытой сессии (`handlePreOpenTurnError`, `onProviderErrorDelta`, `case "error"`, `onTurnBoundary`).

3. **Поведение при реальном слёте входа (`auth-dead` при живой сети) на старте и пробуждении сессии.**
   - `internalRefusalCauseOf(errorText, session)` возвращает `"auth-dead"` для `isAuthDead(errorText)`, когда `sessionAuthRefreshNetworkError(session, errorText) === null`.
   - На `thread/resume`, `thread/start`, внутренних стартах ротации и `compactFallback` реальный `auth-dead` проходит через `retryDaemonSessionParked` / `compactParked`: мёртвый аккаунт паркуется с `parkedReason: "auth-dead"` (24 ч, под защитой `checkIneligibleBreaker`), а тред немедленно переезжает на свободный аккаунт с наивысшим `priority` (`resumeOnSibling` с `session/replaced` и `[quota-rotation-handoff]` для `resume`, прямой перезапуск для `start`).
   - Если в пуле не осталось ни одного живого аккаунта (либо в direct-режиме без пула), возвращается чистая команда повторного входа `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy --gemini-dir <geminiDir> login --no-browser` (или `agy login` в direct-режиме) без утечки пути `acp-shim.mjs`.

## Рассмотренные альтернативы

- **Безусловно добавить `isAuthDead` в `internalRefusalCauseOf` без проверки сетевого лога `agy`.** Отклонено: при отключённом Wi-Fi или сбое DNS `agy` возвращает идентичный `-32000 Authentication required`, что ложно парковало бы живые аккаунты на 24 часа и уничтожало контекст открытых тредов фоновыми keepalive-пингами.
- **Отвечать ошибкой сразу на `thread/resume` при сетевом сбое рефреша токена.** Отклонено: `host-daemon` выполняет `thread/resume` до отправки `turn/start`, поэтому отказ на `thread/resume` обрывает `turn.submit` до того, как обёртка увидит префикс `[orchestrator:keepalive]`, и рисует красную плашку ошибки на фоновом прогреве кэша.

## Последствия

- При реальном слёте авторизации у резервного или основного аккаунта спящие и новые чаты автоматически переключаются на старший живой аккаунт по порядку приоритетов владельца без ручного вмешательства и без застревания на отвалившемся аккаунте.
- Временная пропажа Wi-Fi или DNS на ноутбуке больше не вызывает красных ошибок `Authentication required ... acp-shim.mjs --login` на фоновых пингах `[orchestrator:keepalive]`, не паркует живые аккаунты и сохраняет серверную историю разговора для продолжения после возврата сети.

## New Entities

- `isAuthRefreshNetworkError` [new], `recentAgyAuthNetworkError` [new] (`plugins/bb-plugin-provider-agy/src/accounts.ts`)
- Side-channel событие `session-init-error` [new] и поле `childPid` [new] в `prompt-result` (`plugins/bb-plugin-provider-agy/src/acp-shim.mjs`)
- Поля `WSession.geminiDir` [new], `WSession.lastChildPid` [new], `WSession.offlineResumeError` [new] и функции `sessionAuthRefreshNetworkError` [new], `formatOfflineAuthMessage` [new], `formatHonestAuthDeadMessage` [new], `settleOfflineSessionInit` [new], `skipKeepaliveWithWarning` [new], `skipKeepaliveOnOfflineAuth` [new] (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`)
