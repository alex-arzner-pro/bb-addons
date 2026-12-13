# Договор приёмки — `provider-agy` + `orchestrator`: подсказка восстановления контекста после ротации и сжатия (PLUG-534)

- **Вид работы:** смена поведения (статичный текст подсказок). Нормативный текст обновлён до кода: `docs/specs/provider-agy-recovery.md` — ревизия 12, §2.1; `docs/specs/orchestrator.md` — ревизия `34.54`, §30 п.1 и п.5, §16.5 «Памятка после сжатия».
- **ADR:** не нужен — выкладка с `--no-adr`: меняются только около десяти строк статичного текста промптов и ролей; архитектурные границы, схема БД, настройки, события и протоколы ACP / stream-json не меняются.
- **Область кода:**
  - `plugins/bb-plugin-provider-agy/src/recovery.ts` — `contextRecoveryHint` [new] и `HANDOFF_FILES_HINT` [new]; необязательное поле `threadId?: string | null` [new] в аргументах `buildQuotaHandoffPrompt`; строка `CONTEXT RECOVERY` перед `NEXT STEP`; `HANDOFF_FILES_HINT` в `compactSeedPrompt` и `compactMemoPrompt`; уточнение комментария-шапки (строки 1–9) под импорт `contextRecoveryHint` и `HANDOFF_FILES_HINT` в `plugins/bb-plugin-provider-agy/src/provider-bridge.ts` (provider-agy-recovery §2.1 п.4);
  - `plugins/bb-plugin-provider-agy/host.ts` — повторный экспорт `contextRecoveryHint` и `HANDOFF_FILES_HINT` из `plugins/bb-plugin-provider-agy/src/recovery.ts` рядом с `experimental_providerBridge` и уточнение комментария-шапки (provider-agy-recovery §2.1 п.4); выбор транспорта не меняется;
  - `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts` — три вызова `buildQuotaHandoffPrompt` передают `session.threadId`;
  - `plugins/bb-plugin-provider-agy/src/provider-bridge.ts` — копии транспорта stream-json (`buildQuotaHandoffPrompt`, `compactSeedPrompt`, `compactMemoPrompt`) получают те же строки через импорт `contextRecoveryHint` и `HANDOFF_FILES_HINT` из `plugins/bb-plugin-provider-agy/src/recovery.ts`, id треда — `session.threadId`;
  - `plugins/bb-plugin-orchestrator/src/i18n/ru.ts` и `plugins/bb-plugin-orchestrator/src/i18n/en.ts` — конец строк role.body.architect и wd.compactReminder.
- **Не менять:** `plugins/bb-plugin-orchestrator/src/agent-config.ts` (в том числе `buildAgentConfiguration`), `plugins/bb-plugin-orchestrator/src/roles.ts` (подстановка `{handoff}` уже есть в `roleInstructions`), `plugins/bb-plugin-orchestrator/src/watchdog.ts` (условие отправки памятки и подстановки `{parts}`/`{handoff}`), `threadHistoryHint` (`--limit 30`), прочие строки каталогов, лимиты размера промптов, автомат ротации и сжатия вручную, схему БД и настройки.
- **Область тестов:** новые проверки `PLUG-534 (H1) …` [new] в `plugins/bb-plugin-provider-agy/harness-rotation.mjs` и (для транспорта ACP, рядом с существующей проверкой `rotation/handoff-prompt`) в `plugins/bb-plugin-provider-agy/harness-acp.mjs`; новые тесты `PLUG-534 (H2) …` [new] в `plugins/bb-plugin-orchestrator/tests/roles.test.ts` и `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts`; регрессия — существующие наборы обоих плагинов.
- **Вне области:** вызовы внешних моделей и классификаторов, фоновые генераторы сводок, чтение мостом или плагином HANDOFF.md, хранилища треда и журнала BB, динамическая перенастройка агентов, ядро BB и другие плагины.

## Контракт изменения

1. **Ротация по квоте (provider-agy-recovery §2.1 п.1).** В промпте с меткой `HANDOFF_TAG` строка от `contextRecoveryHint(threadId)` стоит сразу после блока `WORKING-TREE STATE (…)` и перед `NEXT STEP`; текст — ровно шаблон §2.1 п.1, `<id>` — непустой `threadId` после `trim()`, иначе буквально строка $BB_THREAD_ID (ссылка на переменную окружения `BB_THREAD_ID`). Транспорты ACP (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts` → `plugins/bb-plugin-provider-agy/src/recovery.ts`) и stream-json (`plugins/bb-plugin-provider-agy/src/provider-bridge.ts`) дают одну и ту же строку.
2. **Сжатие вручную (§2.1 п.2).** Промпты с меткой `COMPACT_HANDOFF_TAG` (`compactSeedPrompt` и `compactMemoPrompt`, обе версии) содержат значение `HANDOFF_FILES_HINT` рядом с `threadHistoryHint`; ход памятки остаётся только на чтение.
3. **Сохранность (§2.1 п.3).** Цикл `while (goalSource.startsWith(HANDOFF_TAG))` остаётся в обеих версиях `buildQuotaHandoffPrompt`; лимиты цели (2000), `HANDOFF_STREAMED_TEXT_CAP`, сводки `git diff --stat` (1500) и `COMPACT_SUMMARY_CAP` прежние; `contextRecoveryHint` и `HANDOFF_FILES_HINT` — не длиннее 600 символов каждый.
4. **Роль архитектора (orchestrator §30 п.5).** Тело роли в обеих локалях заканчивается пунктом хендоффа ровно по тексту §30 п.5; `{handoff}` подставляется `roleInstructions` значением `handoffPath` (по умолчанию `DEFAULT_HANDOFF_PATH`); итог с role.auto.architect и role.mand.roleOwner меньше `ROLE_INSTRUCTIONS_MAX`.
5. **Памятка после сжатия (orchestrator §16.5).** Строка wd.compactReminder в обеих локалях заканчивается текстом §16.5 «Подсказка восстановления»; начало строки, подстановки и условие отправки прежние.
6. **Кэш системного промпта.** `buildAgentConfiguration` не меняется и не читает диск, хранилище треда или журнал BB: при одинаковых входах результат побайтно одинаков.

## Критерии приёмки (`H1..H4`)

Фикстуры: существующий поддельный agy и пул из трёх аккаунтов набора `harness-rotation.mjs` (фазы ротации stream-json, фаза `acp-rotation`, сценарии сжатия вручную с пересказом и без него); для `orchestrator` — каталоги `createT("ru")` и `createT("en")` и подставной журнал координатора из существующего теста §16.5 в `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts`.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **Промпты `provider-agy` (provider-agy-recovery §2.1):** (а) промпт ротации по квоте с меткой `HANDOFF_TAG` на обоих транспортах содержит `CONTEXT RECOVERY`, `$BB_THREAD_STORAGE/HANDOFF.md`, `$BB_THREAD_STORAGE` и `bb thread messages <id треда> --limit 15` с реальным id треда фикстуры, причём `CONTEXT RECOVERY` стоит после `WORKING-TREE STATE` и до `NEXT STEP`; проверку транспорта ACP допускается вести в `plugins/bb-plugin-provider-agy/harness-acp.mjs` рядом с `rotation/handoff-prompt`; (б) `contextRecoveryHint` и `HANDOFF_FILES_HINT` импортируются напрямую из собранного `./dist/host.js` (повторный экспорт `plugins/bb-plugin-provider-agy/host.ts`, без загрузки исходников `.ts`): `contextRecoveryHint(null)` и `contextRecoveryHint("  ")` дают `bb thread messages $BB_THREAD_ID --limit 15`, `contextRecoveryHint("thr_x")` — `bb thread messages thr_x --limit 15`; длина каждой строки и `HANDOFF_FILES_HINT` ≤ 600; (в) промпты с меткой `COMPACT_HANDOFF_TAG` на обоих транспортах (ACP и stream-json; с пересказом и памятка без него) содержат `$BB_THREAD_STORAGE/HANDOFF.md` и прежний `--limit 30` из `threadHistoryHint`; (г) повторная (каскадная) ротация даёт промпт, где `HANDOFF_TAG` встречается ровно один раз | `plugins/bb-plugin-provider-agy/harness-rotation.mjs` и `plugins/bb-plugin-provider-agy/harness-acp.mjs`: проверки `PLUG-534 (H1) …` [new]; `npm run typecheck` и `bb plugin build .` в `plugins/bb-plugin-provider-agy` перед запуском харнессов | `0 FAIL`, код возврата `0` |
| H2 | **Тексты `orchestrator` (§30 п.5, §16.5):** для `ru` и `en` `roleInstructions("architect", { t })` содержит `$BB_THREAD_STORAGE/HANDOFF.md` (путь по умолчанию) и `bb thread messages --self --limit 10`, а с `handoffPath: "/x/h.md"` — `/x/h.md` и ни одного буквального `{handoff}`; длина с `approvalMode: "auto"` и `handoffPath` длиной 256 — строго меньше `ROLE_INSTRUCTIONS_MAX`; тексты остальных ролей не изменились. Памятка после события сжатия (тест §16.5) в обеих локалях содержит путь хендоффа, `$BB_THREAD_STORAGE` и `bb thread messages --self --limit 10`, по-прежнему одна на событие сжатия | `plugins/bb-plugin-orchestrator/tests/roles.test.ts` и `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts`: тесты `PLUG-534 (H2) …` [new] | `ok` |
| H3 | **Без побочных эффектов для кэша (§30 п.5):** `git diff <base>..HEAD` по файлу `plugins/bb-plugin-orchestrator/src/agent-config.ts` пуст; существующие тесты `plugins/bb-plugin-orchestrator/tests/agent-config.test.ts` проходят; два вызова `buildAgentConfiguration` с одинаковыми входами дают глубоко равный результат | `git diff`; `plugins/bb-plugin-orchestrator/tests/agent-config.test.ts` | пусто; `ok` |
| H4 | **Зелёные проверки и релиз:** `scripts/check-changed-plugins.sh` по `bb-plugin-provider-agy` и `bb-plugin-orchestrator` проходит; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK`; выкладка `release` в основную ветку с `--no-adr` и перезагрузка обоих плагинов | раздел «Как проверять» | код `0`, `0` находок |

После выкладки в основную ветку (не проверка исполнителя): `bb plugin reload provider-agy` и `bb plugin reload orchestrator`; новые строки присутствуют в живых артефактах.

## Новые сущности

- `contextRecoveryHint` — помощник строки `CONTEXT RECOVERY` в `plugins/bb-plugin-provider-agy/src/recovery.ts`.
- `HANDOFF_FILES_HINT` — константа с упоминанием файла хендоффа и файлов хранилища треда в `plugins/bb-plugin-provider-agy/src/recovery.ts`.
- Повторный экспорт `contextRecoveryHint` и `HANDOFF_FILES_HINT` из `plugins/bb-plugin-provider-agy/host.ts` (для харнессов через `dist/host.js`).
- `threadId` — новое необязательное поле аргументов `buildQuotaHandoffPrompt` в `plugins/bb-plugin-provider-agy/src/recovery.ts`.
- Файл: `docs/specs/acceptance/PLUG-534.md` (этот договор).

Новых колонок, миграций, настроек, событий, ключей `plugin_meta` и ключей каталогов i18n задача не добавляет (меняются только значения role.body.architect и wd.compactReminder).

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталогов плагинов).

Из `plugins/bb-plugin-provider-agy`:

```text
npm run typecheck
bb plugin build .
node harness-rotation.mjs
node harness-acp.mjs
```

`bb plugin build .` идёт до харнессов: они импортируют собранный `dist/host.js`, поэтому проверяется свежая сборка.

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
NODE_ENV=test node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/roles.test.ts tests/watchdog.test.ts tests/agent-config.test.ts
NODE_ENV=test npm test
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: харнессы `harness-rotation.mjs` и `harness-acp.mjs` — `0 FAIL`, код возврата `0`; тесты `H2–H3` и все существующие наборы проходят со статусом `ok`; `bb plugin build .`, `npm run typecheck`, `check-changed-plugins.sh`, `git diff --check` и `gitleaks` возвращают код `0`.
