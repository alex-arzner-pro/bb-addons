# Договор приёмки — `orchestrator`: пакеты ролей (Custom Role Packs), Волна 1 — ревизии в SQLite, выдача и `orchestrator_role_doc`, меню «Роль», анти-матрёшка, двойной контур путей коммита (PLUG-539)

- **Вид работы:** новая возможность (надстройка над встроенными ролями). Нормативный текст обновлён до кода: `docs/specs/orchestrator-custom-roles.md` [new] — ревизия `1.0`, `docs/specs/orchestrator.md` — ревизия `34.58`, `docs/specs/orchestrator-release.md` — ревизия `11.27`.
- **Нормативный текст:** `docs/specs/orchestrator-custom-roles.md` §0–§11, §13, §14 (часть «Волна 1»); `docs/specs/orchestrator.md` §42 и перекрёстные ссылки §3, §4, §13, §18.6, §24.1, §25, §38, §41; `docs/specs/orchestrator-release.md` §2 шаг 1, §3.
- **ADR:** [ADR-0083](../../adr/0083-orchestrator-custom-role-packs.md) [new].
- **Область кода:**
  - `plugins/bb-plugin-orchestrator/src/store.ts` — миграция `82` в конце `MIGRATIONS`; методы `setThreadRole`, `setRoleManual`, `setPendingRole`, `pendingRole`, `threadRole` и типы `ThreadRoleRow`, `DelegationRow` по custom-roles §1, §8 п.3;
  - `plugins/bb-plugin-orchestrator/src/role-packs.ts` [new] — валидатор, компилятор, разрешение, деактивация, сборка инструкции (custom-roles §3–§5, §7.1);
  - `plugins/bb-plugin-orchestrator/src/role-pack-gate.ts` [new] — серверный гейт путей (custom-roles §10.3);
  - `plugins/bb-plugin-orchestrator/src/roles.ts` — `decideRoleBinding` [new], `decideRole` как обёртка, запись привязки в `handleMessageDispatch`, пятый аргумент `RecordInherited` (custom-roles §8);
  - `plugins/bb-plugin-orchestrator/src/agent-config.ts` — пробы привязки, выдача с пакетом, анти-матрёшка в `effectiveRoleId` (custom-roles §6, §9 п.2);
  - `plugins/bb-plugin-orchestrator/server.ts` — RPC `availableRoles` [new] и изменённые `setPendingRole`, `pendingRole`, `threadRole`, `setThreadRole` (`pendingRoleRpc`, `threadRoleRpc`), настройка `defaultRole`, регистрация `orchestrator_role_doc` [new], проводка проб, `resolveHandoffRole` (custom-roles §6–§9);
  - `plugins/bb-plugin-orchestrator/src/project-config.ts` — токен пакета в `projectConfigs.<proj>.defaultRole` (custom-roles §7.3);
  - `plugins/bb-plugin-orchestrator/app.tsx` — `RoleApprovalMenu` (custom-roles §7.4);
  - `plugins/bb-plugin-orchestrator/src/watchdog.ts` (`collectRoundResult`), `plugins/bb-plugin-orchestrator/src/remote-delegate.ts` (`pullRemoteDelegationIntoQuarantine`), `plugins/bb-plugin-orchestrator/src/merge.ts` (`runMerge`) — вызовы гейта (custom-roles §10.3 п.6);
  - `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts` — `matchRoleAllowedPath` [new], `isProtectedDotBbRolePath` [new], `checkRolePackEntry` [new], экспорт `isCoordinatorDocPath` [new] (custom-roles §10.1–§10.2);
  - `plugins/bb-plugin-orchestrator/hooks/hook-lib.mjs` (`readThreadRole`), `plugins/bb-plugin-orchestrator/hooks/pre-commit` — ранний барьер (custom-roles §10.4);
  - `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts`, `plugins/bb-plugin-orchestrator/src/release.ts` (`PRE_COMMIT_MESSAGE_KEYS`) — ключи custom-roles §11.
- **Не менять:** записи `MIGRATIONS[0..81]`; `RoleId`, `ROLE_IDS`, `WINDOW_ROLE_IDS`, `PICKABLE_ROLE_IDS`, `ROLES`, `roleForLevel`, тексты встроенных ролей и `roleInstructions` для них; `roleTexts`, `handoffPath`, правило маршрутизации и `ROUTING_RULE_MAX`; функцию `isCoordinatorDocPath` в хуке; `fallbackAgentConfiguration`; поведение сторожей, `tell`, `keepAlive`, `release`, уборщика, `spec-gate`, графа задач и автоперевода координатора для тредов без пакета; запись `NULL` в `delegations.role_pack` и `delegations.role_pack_rev` раздачей `delegate`.
- **Вне области (Волна 2):** `delegate --role`, `role-level-mismatch`, `role-cannot-be-delegated`, `policy.levels.<lvl>.rolePack`, реклама пакетов в схеме `orchestrator_delegate`, CLI `bb orchestrator role` (кроме прежнего `role set <thread> none`), встроенные пресеты; ядро BB и другие плагины.

## Контракт изменения

1. **Модель (custom-roles §1).** `thread_roles.role` — всегда встроенный `RoleId` или `none`; привязка `(role_pack, role_pack_rev)` — рядом; каждая запись `thread_roles` пишет обе колонки (без пакета — `NULL`); токен селектора — `RoleId`/`none` или `pack:<id>` (`ROLE_PACK_TOKEN_RE` [new]).
2. **Хранилище (custom-roles §2).** Одна миграция с индексом `82`: `role_pack_revisions`, индекс `role_pack_revisions_content_idx`, `role_packs`, `role_pack_files` [new] и пять колонок `ALTER TABLE` — текст SQL ровно из custom-roles §2.
3. **Валидатор и компилятор (custom-roles §3–§4).** `validateRolePackDir` [new], `installRolePackRevision` [new], `deactivateRolePack` [new]; `content_sha256` по канонической записи; переиспользование ревизии в той же `(scope, pack_id)`; `fs.watch` не используется; `PluginAgentConfiguration.skills` пакетом не пополняется.
4. **Бюджет (custom-roles §5).** `composeRolePackInstructions` [new]; проверка худшего случая по `T_RU` и `createT("en")` при `approvalMode = "auto"` против `ROLE_INSTRUCTIONS_MAX`.
5. **Выдача и инструмент (custom-roles §6).** Инструменты — `tools_json` ревизии плюс `orchestrator_role_doc` при непустом `doc_paths_json`; скиллы — архетипа; `orchestrator_role_doc` регистрируется всегда.
6. **Выбор и привязка (custom-roles §7–§8).** RPC и меню по токенам; `decideRoleBinding` пишет `(role, role_pack, role_pack_rev)` синхронно в хуке до первого `configure`; `handoff` и боковые чаты наследуют привязку; мягкий откат по custom-roles §4 п.6.
7. **Анти-матрёшка (custom-roles §9 пп. 1–3).**
8. **Контур путей (custom-roles §10).** Общие функции в `leak-scan.ts`, `verifyRolePackPathsRange` [new] в трёх точках вызова, ранний барьер в хуке; `renderPreCommit(T_RU)` побайтно равен `plugins/bb-plugin-orchestrator/hooks/pre-commit`.

## Критерии приёмки (CR1–CR5, CR10 для Волны 1)

Фикстуры: временные каталоги пакетов (создаются тестом в системном временном каталоге), временные git-репозитории, база в памяти с полным `MIGRATIONS`; строки `delegations.role_pack*` заполняются фикстурой напрямую.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| CR1 | **Валидатор и компилятор (custom-roles §2–§5):** отказ `reserved-role-id` для каждого зарезервированного `id`; `symlink-forbidden` для ссылки на месте корня, `ROLE.md`, `references/`, `templates/` и файла; `role-pack-too-large` при сумме `262145` байт; `role-pack-invalid` для `tools` вне `ROLES[extends].tools`, для полей `skills`, `output`, `pickable`, для 17-го файла в `references/`, для небезопасного глоба и для `allowedPaths` без `git: paths`; `role-pack-git-mode` для каждой недопустимой пары матрицы; `role-pack-too-long`, когда собранный `L1` длиннее 2500 только в одном из языков (`RU` или `EN`) при `approvalMode = "auto"`, и проход ровно на границе 2500; повторный `installRolePackRevision` того же содержимого возвращает тот же `revId` и `reused: true`, строк не прибавляется; в исходниках плагина нет `fs.watch`, а выдача с пакетом не содержит чужих скиллов; миграция `82` проходит на базе с миграциями `0..81` с сохранением строк | `plugins/bb-plugin-orchestrator/tests/role-packs.test.ts`: `PLUG-539 (CR1) …` [new]; `plugins/bb-plugin-orchestrator/tests/migrations.test.ts`: `PLUG-539 (CR1) migration 82 …` [new] | `ok` |
| CR2 | **Архетип и анти-матрёшка (custom-roles §1, §9):** после любой записи с пакетом `thread_roles.role` — встроенный `RoleId`; `extends: orchestrator` в проектной области — `role-pack-scope`; проектный пакет с `id` глобального пакета `extends: orchestrator` не перекрывает его в `resolveRolePack`; `setThreadRole` с `orchestrator` и с пакетом `extends: orchestrator` на треде с родителем, на треде исполнителя делегирования, на помощнике и на строке с `source = "delegate"` — `role-not-allowed`, на корневом треде без признаков — `ok`; `effectiveRoleId` для строки `orchestrator` с привязкой на треде с родителем возвращает `none`, а выдача не содержит ни инструментов, ни текста пакета | `plugins/bb-plugin-orchestrator/tests/role-packs.test.ts`: `PLUG-539 (CR2) …` [new]; `plugins/bb-plugin-orchestrator/tests/agent-config.test.ts`: `PLUG-539 (CR2) …` [new] | `ok` |
| CR3 | **Неизменяемость и материалы (custom-roles §4 п.4, §6):** тред с `role_pack_rev = R1` после установки ревизии `R2` получает от `buildAgentConfiguration` побайтно ту же `instructions`, что до установки; новый тред получает `R2`; `orchestrator_role_doc` без `path` возвращает `doc_paths_json` ревизии треда, с `path` из списка — содержимое из `role_pack_files`, с `../ROLE.md`, абсолютным путём и путём в другом регистре — `role-doc-not-found`; тред без привязки — `role-doc-unavailable`; в `instructions` нет абсолютных путей (нет подстроки временного каталога фикстуры) | `plugins/bb-plugin-orchestrator/tests/role-packs.test.ts`: `PLUG-539 (CR3) …` [new] | `ok` |
| CR4 | **Выбор, привязка и откат (custom-roles §4 пп. 5–6, §7, §8):** `availableRoles` возвращает встроенные роли в порядке `WINDOW_ROLE_IDS` и только активные пакеты, проектный перекрывает глобальный с тем же `id`; `RoleApprovalMenu` строит список из `availableRoles` и показывает секцию одобрения по `base`; хук на первом ходу делегированного треда с фикстурой `delegations.role_pack_rev` пишет `(role, role_pack, role_pack_rev)` в `thread_roles` до первого вызова `configure` (порядок вызовов фиксирует тест); боковой чат и преемник `handoff` получают привязку источника; `pendingRole` и `defaultRole` с токеном пакета дают привязку к активной ревизии; `deactivateRolePack` без `force` при живой ссылке — `role-pack-in-use`, с `force` — `active = 0`; тред с отсутствующей ревизией получает выдачу своего встроенного `role` (не пустую), `defaultRole` с пропавшим пакетом — `executor` | `plugins/bb-plugin-orchestrator/tests/role-packs.test.ts`: `PLUG-539 (CR4) …` [new]; `plugins/bb-plugin-orchestrator/tests/roles.test.ts`: `PLUG-539 (CR4) …` [new] | `ok` |
| CR5 | **Контур путей (custom-roles §10):** `verifyRolePackPathsRange` на временном репозитории даёт `role-path-violation` для `git: none` с собственным коммитом; для `docs-only` и `paths` — для пути вне разрешённых, удаления (`D`) вне разрешённых, смены типа (`T`), режима `120000` и `160000`, пути `.BB/Orchestrator/Roles/x.md`, коммита слияния с правкой вне разрешённых; проходит для коммитов целевой ветки, принесённых `git merge --ff-only`; вызовы из `collectRoundResult`, `pullRemoteDelegationIntoQuarantine` и `runMerge` отказывают при коммите, сделанном с `--no-verify` и без `BB_THREAD_ID`; хук `pre-commit` читает `role_pack_rev` из `data.db` по `BB_THREAD_ID` в репозитории, `commonDir` которого не связан ни с одним проектом, отказывает `rolePackPath`, `rolePackMode`, `rolePackNoCommit` по случаям выше и не отказывает на копии разрешённого файла в разрешённый путь (нет `--find-copies-harder`); `renderPreCommit(T_RU)` побайтно равен `plugins/bb-plugin-orchestrator/hooks/pre-commit` | `plugins/bb-plugin-orchestrator/tests/role-pack-gate.test.ts`: `PLUG-539 (CR5) …` [new]; `plugins/bb-plugin-orchestrator/tests/pre-commit.test.ts`: `PLUG-539 (CR5) …` [new]; `plugins/bb-plugin-orchestrator/tests/i18n.test.ts`: `PLUG-539 (CR5) …` [new] | `ok` |
| CR10 | **Регрессия и публикация (Волна 1):** `npm run typecheck` и `npm run build` — код `0`; полный `NODE_ENV=test npm test` в `plugins/bb-plugin-orchestrator` зелёный без изменения проверок существующих тестов; `git diff --check` чистый; `gitleaks` — `0` находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов, трейлеров соавторства; `spec_review` — `OK`, ревью кода — `OK`; публикация в `origin/main` через `bb orchestrator release` | команды раздела «Как проверять» | код `0`, `ok` |

## Новые сущности

- Файлы: `docs/specs/orchestrator-custom-roles.md`, `docs/adr/0083-orchestrator-custom-role-packs.md`, `docs/specs/acceptance/PLUG-539.md` (этот договор), `plugins/bb-plugin-orchestrator/src/role-packs.ts`, `plugins/bb-plugin-orchestrator/src/role-pack-gate.ts`, `plugins/bb-plugin-orchestrator/tests/role-packs.test.ts`, `plugins/bb-plugin-orchestrator/tests/role-pack-gate.test.ts`.
- Схема: таблицы `role_packs`, `role_pack_revisions`, `role_pack_files`, индекс `role_pack_revisions_content_idx`, колонки `role_pack`, `role_pack_rev`.
- Функции и типы: `validateRolePackDir`, `installRolePackRevision`, `deactivateRolePack`, `resolveRolePack`, `composeRolePackInstructions`, `decideRoleBinding`, `RoleBinding`, `RolePackToken`, `ROLE_PACK_TOKEN_RE`, `AvailableRole`, `matchRoleAllowedPath`, `isProtectedDotBbRolePath`, `checkRolePackEntry`, `verifyRolePackPathsRange`.
- RPC и инструмент: `availableRoles`, `orchestrator_role_doc`.
- Коды: `reserved-role-id`, `symlink-forbidden`, `role-pack-invalid`, `role-pack-too-large`, `role-pack-too-long`, `role-pack-git-mode`, `role-pack-scope`, `role-pack-in-use`, `role-pack-not-found`, `role-doc-unavailable`, `role-doc-not-found`, `role-path-violation`.
- Ключи i18n: `role.pack.docs`, `app.rolePackBadge`, `wd.rolePathViolation`, `mg.rolePathViolation`, `hookPc.rolePackNoCommit`, `hookPc.rolePackPath`, `hookPc.rolePackMode`, `tool.roleDoc`, `tool.roleDocPath`, группа `rp.*`.
- Поля: `base`, `rolePackRev`, `rolePackId`, `rolePack`, `gitMode`, `allowedPaths`, `reused`, `revId`.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
npm run build
NODE_ENV=test node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/role-packs.test.ts tests/role-pack-gate.test.ts tests/migrations.test.ts tests/pre-commit.test.ts tests/i18n.test.ts tests/agent-config.test.ts tests/roles.test.ts
NODE_ENV=test npm test
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: тесты CR1–CR5 и все существующие наборы проходят со статусом `ok`; `npm run typecheck`, `npm run build`, `git diff --check` и `gitleaks` возвращают код `0`.
