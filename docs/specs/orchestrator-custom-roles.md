---
title: Orchestrator — пакеты ролей (Custom Role Packs) поверх встроенных архетипов
status: approved
updated: 2026-12-16
revision: 1.0 (r1.0 / PLUG-539, ADR-0083 — единая спецификация Волны 1 (хранилище ревизий, валидатор и компилятор, сборка инструкции, `orchestrator_role_doc`, меню «Роль», анти-матрёшка, двойной контур путей коммита) и Волны 2 (`delegate --role`, `policy.levels.<lvl>.rolePack`, реклама в схеме `orchestrator_delegate`, CLI `bb orchestrator role`, встроенные пресеты))
adr: ../adr/0083-orchestrator-custom-role-packs.md
---

# Пакеты ролей (Custom Role Packs)

Расширение [спеки оркестратора](orchestrator.md) (orchestrator §13 роли, §42 сводка). Ссылки «§N» без имени документа — на разделы этого документа; разделы основной спеки помечены «orchestrator §N». Решения и отвергнутые варианты — [ADR-0083](../adr/0083-orchestrator-custom-role-packs.md) [new]. Договор приёмки Волны 1 — [PLUG-539](acceptance/PLUG-539.md) [new].

**Зачем.** Встроенных ролей (`orchestrator`, `executor`, `auditor`, `researcher`, `architect`) не хватает для узких специалистов: автор спек, тестировщик, специалист по безопасности, маркетолог. Пользователю нужен свой текст роли, свои справочные материалы и шаблоны, своё ограничение путей коммита — без форка плагина и без риска сломать закрытые перечисления ролей, на которых держатся сторож, выкладка и уборщик. Прежний черновик «свои роли — JSON в настройке `roles`» (orchestrator §13.4) заменяется этим документом.

## 0. Термины и разделение на волны

- **Архетип** — встроенная роль, которую расширяет пакет: `orchestrator`, `executor`, `auditor`, `researcher`, `architect` (поле `extends`). Роли `helper`, `release-auditor` и `none` архетипами не бывают.
- **Пакет роли** — папка с `ROLE.md` и необязательными `references/`, `templates/`; идентификатор `pack_id`.
- **Ревизия** — неизменяемая скомпилированная копия пакета в SQLite (`role_pack_revisions` + `role_pack_files`), идентификатор `rev_id`.
- **Область** (`scope`) — `"*"` для глобального пакета или `projectId` для пакета проекта.
- **Токен селектора** — строка выбора роли в RPC и настройках: встроенный `RoleId` (или `none`) либо `pack:<pack_id>`.
- **Привязка** — пара `(role_pack, role_pack_rev)` рядом со встроенной ролью треда или делегирования.

| Возможность | Волна 1 (`PLUG-539`) | Волна 2 |
|---|---|---|
| Миграция `82`: `role_packs`, `role_pack_revisions`, `role_pack_files`, новые колонки (§2) | да | — |
| Валидатор `ROLE.md`, компилятор ревизий, идемпотентность по `content_sha256`, деактивация (§3–§4) | да (API модуля, без CLI) | CLI `install`, `new`, `validate`, `export`, `remove` |
| Сборка инструкции `L1` и проверка бюджета (§5) | да | — |
| Выдача в `configure` и инструмент `orchestrator_role_doc` (§6) | да | CLI `role doc` |
| RPC `availableRoles`, токены в `setThreadRole`/`setPendingRole`/`threadRole`/`pendingRole`, `defaultRole`, меню `RoleApprovalMenu` (§7) | да | CLI `role set`, `list`, `show` |
| Привязка на первом ходу, `handoff`, боковые чаты, мягкий откат (§8) | да (проводка и чтение колонок `delegations`) | запись колонок `delegations` раздачей |
| Анти-матрёшка (§9) | `setThreadRole`, `effectiveRoleId`, запрет в проектной области | отказ `role-cannot-be-delegated` в `delegate` |
| Двойной контур путей коммита (§10) | да | — |
| `delegate --role`, `policy.levels.<lvl>.rolePack`, реклама через `PluginAgentToolSelection` (§12.1–§12.3) | — | да |
| 8 встроенных пресетов, CLI `role presets` (§12.5) | — | да |

В Волне 1 у пользователя нет команды установки: ревизии создаёт функция модуля `installRolePackRevision` (§4), её вызывают тесты и (в Волне 2) CLI. Всё остальное в Волне 1 работает с тем, что лежит в базе. Колонки закрепления раунда `delegations.role_pack`, `delegations.role_pack_rev`, `delegations.role_pack_base_sha`, `delegations.role_pack_target_url` и `delegations.role_pack_target_branch` в Волне 1 заполняются только тестовыми фикстурами; `delegate` пишет в них `NULL`. Гейт путей (§10.3), привязка первого хода и точки записи роли раздачей (§8), классификация строки сторожем (§8 п.4) и хук (§10.4) в Волне 1 уже читают эти колонки.

## 1. Модель надстройки

1. **`thread_roles.role` — всегда встроенный `RoleId`** (`orchestrator | executor | auditor | researcher | architect | helper | release-auditor`) или `none`. Закрытые перечисления и SQL-запросы по `role` в сторожах (orchestrator §5, §5.6), `tell` (orchestrator §39), `keepAlive` (orchestrator §36), `merge` (orchestrator §14), `release`, уборщике (orchestrator §15), `spec-gate` (orchestrator §31), графе задач (orchestrator §27–§28) и автопереводе координатора (orchestrator §5.7) не меняются: тред с пакетом `extends: executor` для них — обычный `executor`.
2. **Специализация — рядом, в nullable-колонках:** `thread_roles.role_pack`, `thread_roles.role_pack_rev`; `pending_roles.role_pack`; `delegations.role_pack`, `delegations.role_pack_rev` и закрепление раунда `delegations.role_pack_base_sha`, `delegations.role_pack_target_url`, `delegations.role_pack_target_branch` (§2 п.1). `NULL` — пакета нет, поведение до r34.58 бит в бит.
3. **Инвариант согласованности.** При записи привязки `role` равен `extends` ревизии `role_pack_rev`. Чтение, нашедшее расхождение (ревизия с другим `extends`), привязку игнорирует и работает по `role` (журнал `orchestrator: role pack <id>@<rev> extends <x>, row role <y> — ignored`).
4. **Каждая запись `thread_roles` пишет обе колонки привязки.** Запись без пакета (владелец, переход `none`, ленивое исправление orchestrator §17.1, хук и раздача для строки без закрепления) ставит `role_pack = NULL`, `role_pack_rev = NULL`, чтобы смена роли не оставляла устаревшую привязку. Точки, которые записывают роль **треда с закреплённым пакетом** — хук первого хода, шаги раздачи `finishDispatchSteps` и `retrySetupSteps` (`plugins/bb-plugin-orchestrator/src/delegate.ts`), автоперевод координатора (`finishCoordinatorFailover`, `plugins/bb-plugin-orchestrator/src/watchdog.ts`), `handoff` и боковой чат, — пишут роль и привязку одной записью из одного источника (§8 п.4, §8 п.5) и пакет не обнуляют.
5. **Токен селектора.** В RPC (`availableRoles`, `setThreadRole`, `setPendingRole`, `threadRole`, `pendingRole`) и в настройках `defaultRole` / `projectConfigs.<proj>.defaultRole` встроенная роль — прежний `RoleId` или `none`, пакет — `pack:<pack_id>` (регулярное выражение `ROLE_PACK_TOKEN_RE = /^pack:[a-z][a-z0-9-]{1,47}$/`). В таблице `pending_roles` токен хранится парой: `role` — архетип пакета на момент выбора, `role_pack` — `pack_id`.
6. **Две привязки с разным назначением.** Привязка `thread_roles` управляет только выдачей треду (текст, инструменты, `orchestrator_role_doc`). Ограничение путей коммита раунда и опорная роль раунда закреплены за делегированием: `delegations.role_pack_rev`, якорь `delegations.role_pack_base_sha` и доверенная цель `delegations.role_pack_target_url`/`role_pack_target_branch` пишутся один раз при раздаче и больше не меняются. Серверный гейт (§10.3) и хук делегированного треда (§10.4) читают только закрепление делегирования; смена роли треда, сброс привязки (§1 п.4) или деактивация пакета задним числом ограничение раунда не снимают. Пакет на тред с делегированием владелец не ставит (§9 п.5).

## 2. Хранилище: миграция `82`

В конец массива `MIGRATIONS` (`plugins/bb-plugin-orchestrator/src/store.ts`) после миграции `81` (индексы `delegations_task_id_idx`, `delegations_level_status_idx`, orchestrator §40.1) добавляется **одна** запись с индексом `82`, строго append-only, без table-rebuild и без изменения записей `0..81`:

```sql
CREATE TABLE IF NOT EXISTS role_pack_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  extends TEXT NOT NULL,
  default_level TEXT,
  git_mode TEXT NOT NULL,
  allowed_paths_json TEXT NOT NULL,
  tools_json TEXT NOT NULL,
  body_markdown TEXT NOT NULL,
  doc_paths_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS role_pack_revisions_content_idx
  ON role_pack_revisions(scope, pack_id, content_sha256);
CREATE TABLE IF NOT EXISTS role_packs (
  scope TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  active_rev INTEGER NOT NULL REFERENCES role_pack_revisions(id),
  active INTEGER NOT NULL DEFAULT 1,
  source_kind TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, pack_id)
);
CREATE TABLE IF NOT EXISTS role_pack_files (
  rev_id INTEGER NOT NULL REFERENCES role_pack_revisions(id),
  rel_path TEXT NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (rev_id, rel_path)
);
ALTER TABLE thread_roles ADD COLUMN role_pack TEXT;
ALTER TABLE thread_roles ADD COLUMN role_pack_rev INTEGER;
ALTER TABLE pending_roles ADD COLUMN role_pack TEXT;
ALTER TABLE delegations ADD COLUMN role_pack TEXT;
ALTER TABLE delegations ADD COLUMN role_pack_rev INTEGER;
ALTER TABLE delegations ADD COLUMN role_pack_base_sha TEXT;
ALTER TABLE delegations ADD COLUMN role_pack_target_url TEXT;
ALTER TABLE delegations ADD COLUMN role_pack_target_branch TEXT;
```

1. **Поля.** `scope` — `"*"` или `projectId`. `source_kind` — откуда скомпилирована активная ревизия: `repo` (папка `.bb/orchestrator/roles/<id>/` репозитория), `global` (каталог данных), `preset` (встроенный пресет, Волна 2), `test`. `extends`, `git_mode`, `default_level` — нормализованные значения `ROLE.md` (§3.3). `allowed_paths_json` — JSON-массив глобов (`[]` вне `git: paths`). `tools_json` — JSON-массив итогового набора инструментов (явный `tools` или `ROLES[extends].tools`). `body_markdown` — тело `ROLE.md` после frontmatter, без начальных и конечных пустых строк. `doc_paths_json` — отсортированный по кодовым точкам JSON-массив `rel_path` из `role_pack_files` этой ревизии. `rel_path` — строго `references/<имя>` или `templates/<имя>`. **Закрепление раунда** (пишет раздача Волны 2 одной вставкой вместе с `role_pack_rev`, в Волне 1 — только фикстура; после вставки не меняется; перевыпуск сторожа копирует все пять колонок и создаёт копию от того же якоря — это Волна 2 вместе с раздачей, §12.1, а в Волне 1 боевых строк с закреплением нет):
   - `delegations.role_pack_base_sha` — **неизменяемый якорь**: полный 40-значный SHA коммита, от которого сервер **фактически** создаёт рабочую копию раунда. Сервер разрешает его до создания копии одной командой `git rev-parse --verify <x>^{commit}` в репозитории сервера, где `<x>` — для первого захода без `--from` стартовая ветка (`resolveExecutorBaseSha`: `origin/<база>` после `fetch`), для явного `--from` любого вида (`HEAD`, `@`, `refs/heads/<ветка>`, имя ветки, тег, SHA) и для заходов 2+ — точка продолжения (`--from` или `continue_from`). Символическое имя после этого **никогда не разрешается повторно**: ни гейт, ни удалённая вытяжка, ни `merge` не читают `continue_from` и не вызывают `resolveRemoteContinueFromSha` для строки с закреплением. Рабочая копия раунда с пакетом создаётся прямо от этого SHA (`managed-worktree` с `baseBranch: { kind: "named", name: role_pack_base_sha }` для любого захода, в том числе с `--from`), а удалённый раунд стартует с `remote_base_sha = role_pack_base_sha`; поэтому `HEAD` копии в начале раунда равен якорю. Разрешить SHA не удалось — раздача с пакетом не стартует (Волна 2: отказ `role-pack-base-unresolved` [new] до вставки строки);
   - `delegations.role_pack_target_url` — URL удалённого репозитория `origin`, прочитанный сервером при раздаче (до рождения треда исполнителя) командой `git config --get remote.origin.url` в репозитории сервера в контролируемом окружении (§10.3 п.3); `delegations.role_pack_target_branch` — имя базовой ветки раунда, вычисленное сервером тем же правилом, что выбор базы раздачи (пресет, проект, политика, иначе `main`). Пара задаёт доверенную цель гейта (§10.3 п.4); `NULL` в любой из двух — цели нет (строгий режим).
2. **Неизменяемость.** Строки `role_pack_revisions` и `role_pack_files` после вставки не обновляются и не удаляются (в обеих волнах). Меняются только `role_packs.active_rev`, `active`, `source_kind`, `updated_at`.
3. **Внешние ключи** объявлены для документации схемы; `PRAGMA foreign_keys` плагин не включает, целостность держит транзакция компилятора (§4).
4. **Тесты миграций** (`plugins/bb-plugin-orchestrator/tests/migrations.test.ts`): закреплённые хэши `MIGRATIONS[0..54]` и проверки SQL и поведения миграций `0..81` не меняются; добавляется проверка миграции `82` — три таблицы и индекс `role_pack_revisions_content_idx` есть, восемь новых колонок есть в `PRAGMA table_info`, чистый апгрейд базы с миграциями `0..81` сохраняет строки `thread_roles`, `pending_roles`, `delegations` (новые колонки `NULL`), и `MIGRATIONS.length - 1 === 82`.
5. **Единственная разрешённая правка существующего теста.** В тесте `PLUG-537 (A1) migration 81 adds delegations_task_id_idx …` (`plugins/bb-plugin-orchestrator/tests/migrations.test.ts`) утверждение `assert.equal(MIGRATIONS.length - 1, 81, "migration 81 is appended at the tail of MIGRATIONS")` заменяется на `assert.ok(MIGRATIONS.length - 1 >= 81, "migration 81 exists")`: миграция `81` больше не последняя. Остальные проверки этого теста (текст SQL обоих индексов, планы запросов, апгрейд) остаются дословно; утверждение «последняя миграция» переходит в новый тест миграции `82`.

## 3. Пакет на диске и схема `ROLE.md`

### 3.1 Расположение исходников

- **Переносимый каталог репозитория** (по конвенции): `<repo>/.bb/orchestrator/roles/<id>/` — компилируется в область проекта, которому принадлежит репозиторий.
- **Глобальный каталог:** `<BB_DATA_DIR>/plugins/orchestrator/roles/<id>/` — компилируется в область `"*"`.
- Плагин **не следит** за каталогами (`fs.watch` не используется) и **не читает** их при выдаче: в выдачу попадает только скомпилированная ревизия из SQLite. Изменение папки на диске ничего не меняет до явной компиляции (§4).

### 3.2 Состав папки

```text
<id>/
  ROLE.md                обязателен
  references/*.md|*.txt  до 16 файлов
  templates/*.md|*.txt   до 16 файлов
```

1. Допустимы только `ROLE.md` в корне и файлы с расширением `.md` или `.txt` непосредственно в `references/` и `templates/` (без подкаталогов). Любой другой файл или каталог — отказ `role-pack-invalid` с путём.
2. Имя файла в `references/` и `templates/` — `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(md|txt)$`.
3. **Символические ссылки запрещены:** корень пакета, `ROLE.md`, `references/`, `templates/` и каждый файл проверяются асинхронным `lstat` из `node:fs/promises` до чтения; `isSymbolicLink()` на любом из них — немедленный отказ `symlink-forbidden` с путём относительно корня пакета. Файл не обычный (`!isFile()`) — `role-pack-invalid`. Обход каталогов — асинхронный `readdir`, чтение — асинхронный `readFile` (оба из `node:fs/promises`): синхронные `lstatSync` и `readdirSync` в `src/*.ts` и `server.ts` запрещены тестом `plugins/bb-plugin-orchestrator/tests/boundaries.test.ts` («§24.1 п.7.6 … sync-обходов ФС»), этот тест не меняется.
4. **Размер:** сумма байтов всех файлов пакета `<= 256 КиБ` (`262144`), иначе `role-pack-too-large`. Каждый файл — корректный UTF-8 (`TextDecoder` с `fatal: true`), иначе `role-pack-invalid`.
5. **Байт `0x00` запрещён** в `ROLE.md` и в каждом файле `references/*` и `templates/*` (проверка по байтам до декодирования): отказ `role-pack-invalid` с путём и текстом «NUL-байт в файле». Материалы роли — текст, а NUL в тексте ломает как отображение, так и любую разделительную запись.

### 3.3 Frontmatter `ROLE.md`

`ROLE.md` начинается строкой `---`, затем YAML до следующей строки `---`, затем тело в Markdown. YAML разбирается пакетом `yaml` (`parse` с `uniqueKeys: true` и `maxAliasCount: 0`); корень — объект. Неизвестный ключ — отказ `role-pack-invalid` с именем ключа.

| Поле | Обязательно | Правило |
|---|---|---|
| `id` | да | `^[a-z][a-z0-9-]{1,47}$`, совпадает с именем папки; не из зарезервированного списка (п.1) |
| `name` | да | строка 1..64 символа без переводов строки |
| `description` | да | строка 1..160 символов без переводов строки |
| `extends` | да | `orchestrator`, `executor`, `auditor`, `researcher` или `architect` |
| `defaultLevel` | нет | имя уровня `^[a-z][a-z0-9-]{0,31}$`; существование уровня в политике проверяет раздача Волны 2 |
| `git` | нет | `none`, `docs-only`, `paths` или `worktree`; по умолчанию — первый допустимый режим архетипа из таблицы п.2 |
| `allowedPaths` | только при `git: paths` | массив 1..32 безопасных глобов (п.3); при другом `git` ключ запрещён |
| `tools` | нет | массив без повторов, строго подмножество `ROLES[extends].tools` (`plugins/bb-plugin-orchestrator/src/roles.ts`); по умолчанию — весь набор архетипа |

1. **Зарезервированные `id`** (отказ `reserved-role-id`): `none`, `orchestrator`, `executor`, `auditor`, `release-auditor`, `release-audit`, `researcher`, `helper`, `architect`, `spec`, `set`, `list`, `show`, `new`, `install`, `export`, `remove`, `presets`, `validate`, `doc`.
2. **Матрица `(extends, git)`** (первое значение — умолчание; нарушение — отказ `role-pack-git-mode`):

   | `extends` | Допустимый `git` | Область |
   |---|---|---|
   | `executor` | `worktree`, `paths`, `docs-only` | любая |
   | `architect` | `none`, `docs-only` | любая |
   | `auditor` | `none` | любая |
   | `researcher` | `none` | любая |
   | `orchestrator` | `docs-only`, `none` | только `"*"` |

   `extends: orchestrator` в проектной области — отказ `role-pack-scope`. Проектный пакет с тем же `id`, что у глобального пакета `extends: orchestrator`, — отказ `role-pack-scope` при компиляции; если глобальный пакет появился позже, при разрешении (§7.1) глобальный выигрывает.
3. **Безопасный глоб** (отказ `role-pack-invalid` с номером элемента): длина 1..200; только символы `[A-Za-z0-9._@+/*-]`; путь от корня репозитория без ведущего `/`, без `\`, без пустых сегментов, без сегментов `.` и `..`; `*` — любые символы внутри сегмента кроме `/`; сегмент целиком `**` — ноль или больше сегментов; `**` внутри сегмента вместе с другими символами запрещён; первый сегмент не `*` и не `**`; глоб, который сопоставляется с путём под `.bb/orchestrator/roles/` (без учёта регистра), запрещён.
4. **Запрещённые поля:** `skills`, `output`, `pickable` — отказ `role-pack-invalid` (не «неизвестный ключ», а явный текст «поле не поддерживается»). Скиллы выдачи пакета — ровно скиллы архетипа; свои скиллы пакет не добавляет, а `PluginAgentConfiguration.skills` чужими именами не заполняется (неизвестное имя скилла отклоняет всю выдачу плагина в SDK).
5. **Тело** — непустое после обрезки пустых строк; подстановки `{handoff}` и `{review}` в теле пакета не выполняются (текст идёт как есть); дополнения `roleTexts` (orchestrator §18.6) к пакету не применяются.

## 4. Компиляция, ревизии и активация

Модуль `plugins/bb-plugin-orchestrator/src/role-packs.ts` [new] — чистые функции и операции хранилища; всё синхронно, кроме чтения папки (асинхронно, §3.2 п.3).

1. **`validateRolePackDir(dir, scope)`** [new] — асинхронная (`Promise`): читает папку по §3 и возвращает `RolePackCompiled` [new] (нормализованные поля, тело, файлы, `content_sha256`) или список `RolePackIssue` [new] `{ code, path, message }`. Проверка бюджета `L1` (§5) входит в валидацию. Разбор, проверки и хэш после чтения — чистые синхронные функции, их тесты не трогают файловую систему: `compileRolePackFiles` [new] над картой `rel_path → байты` сначала выполняет все проверки §3 (включая запрет NUL, §3.2 п.5) и только для прошедшего набора вызывает `computeRolePackContentSha256` [new].
2. **`content_sha256`** — `computeRolePackContentSha256(entries)` [new]: чистая функция без валидации, вход — список `{ path: string, bytes: Uint8Array }` (`ROLE.md` и файлы пакета) с любыми байтами, выход — SHA-256 в нижнем регистре от канонической записи с префиксами длин (поля не разделяются символами-разделителями, поэтому разные наборы файлов не дают одинаковых байтов даже без запрета NUL из §3.2 п.5; запрет NUL — отдельное правило валидатора, а не условие однозначности):
   ```text
   "bb-role-pack/v1\n"                      — 16 байт ASCII, метка формата
   U32(N)                                    — число записей (ROLE.md + файлы)
   для каждой записи: ROLE.md первой, затем файлы по rel_path в порядке кодовых точек
     U32(длина пути) путь                    — путь в UTF-8 ("ROLE.md" или rel_path)
     U64(длина содержимого) содержимое       — исходные байты файла без нормализации
   ```
   Здесь U32 и U64 — беззнаковые целые big-endian на 4 и 8 байт; порядок записей функция задаёт сама (вход сортируется), поэтому порядок элементов входа на результат не влияет. Область в хэш не входит. Тесты CR1 проверяют два правила **раздельно**: (а) `compileRolePackFiles` отклоняет набор с байтом `0x00` в `ROLE.md` или в файле `references/` (`role-pack-invalid`, хэш не считается); (б) `computeRolePackContentSha256`, вызванная напрямую, даёт разные хэши для двух входов, которые при записи «путь `\0` содержимое `\0`» склеились бы в одинаковые байты (тот же `ROLE.md` плюс один файл `references/a.md` с содержимым `a\0references/b.md\0c` против того же `ROLE.md` плюс двух файлов `references/a.md` = `a` и `references/b.md` = `c`), и эталонный хэш фиксированного корректного набора, который совпадает с `content_sha256` из `compileRolePackFiles` того же набора.
3. **`installRolePackRevision(store, compiled, { scope, sourceKind })`** [new] — одна транзакция `BEGIN IMMEDIATE`:
   - есть строка `role_pack_revisions` с тем же `(scope, pack_id, content_sha256)` — её `id` переиспользуется, новых строк нет;
   - иначе вставляются `role_pack_revisions` и `role_pack_files`;
   - `role_packs` — upsert `active_rev = <id>`, `active = 1`, `source_kind`, `updated_at`.
   Результат: `{ revId, reused: boolean }`.
4. **Живые треды не меняются.** Новая ревизия меняет только `role_packs.active_rev`; `role_pack_rev` уже записанных строк `thread_roles` и `delegations` не трогается — системный промпт живых тредов не меняется, кэш промпта провайдера не инвалидируется. Новую ревизию получают только новые привязки (§8).
5. **`deactivateRolePack(store, scope, packId, { force, isThreadLive })`** [new] — `active = 0`. Без `force` отказ `role-pack-in-use` [new] со списком живых ссылок (не больше 20 в ответе и полный счёт):
   - делегирования в `dispatching`/`running` с `delegations.role_pack = packId` и ревизией этой области;
   - строки `pending_roles` с `role_pack = packId` (для `"*"` — любые проекты без своего пакета с этим `id`; для проекта — этот проект);
   - глобальная настройка `defaultRole` или `projectConfigs.<proj>.defaultRole` со значением `pack:<packId>` в затронутой области;
   - строки `thread_roles` с `role_pack = packId` и `role_pack_rev` ревизии этой области, тред которых живой по необязательной синхронной пробе `isThreadLive(threadId)`; без пробы живыми считаются **все** такие строки (так работает модуль в Волне 1), а CLI Волны 2 передаёт пробу по DTO треда (тред в архиве или удалён — не живой);
   - (Волна 2) `policy.levels.<lvl>.rolePack = packId`.
   С `force` деактивация проходит при любых ссылках: привязанные треды и закреплённые раунды продолжают работать по своей ревизии (п.6), а новые привязки к пакету больше не создаются.
6. **Мягкий откат.** Неактивный пакет не предлагается в меню и не привязывается заново; уже привязанные треды работают по своей ревизии. Если приколотой ревизии нет в базе (повреждение, ручная правка), **выдача** откатывается к встроенному `role` треда с журналом `role-pack-rev-missing` — никогда к пустой выдаче. Мягкий откат касается только выдачи и выбора роли: гейт путей при закреплённой, но недоступной ревизии отказывает (§10.3 п.1). При решении роли (§8) сохранённая пара `pending_roles`, чей пакет перестал разрешаться в активный, даёт архетип из `pending_roles.role`, а токен `defaultRole`, который не разрешается, — встроенное умолчание `executor` (`DEFAULT_ROLE`); оба случая — с журналом `role-pack-missing`; состояние `needs-configuration` из-за пропавшего пакета не возникает. RPC выбора (`setPendingRole`, `setThreadRole`) не откатывают, а отказывают `role-pack-not-found` (§7.2): откат нужен для состояния, которое устарело после записи, а не для нового выбора владельца.

## 5. Сборка инструкции `L1` и бюджет

1. **Состав.** Для треда с действующей привязкой `composeRolePackInstructions(rev, { t, approvalMode })` [new] возвращает:
   ```text
   body_markdown
   [\n role.auto.<extends>]        — только extends orchestrator|architect и approvalMode = "auto"
   [\n role.pack.docs {files}]     — только если doc_paths_json не пуст (опись L2)
   \n role.mand.roleOwner
   [\n role.mand.<extends>]        — только extends orchestrator|executor|auditor
   ```
   Тело пакета заменяет `ROLE_BODY_KEYS[extends]`; всё после тела — нестираемый хвост безопасности архетипа в том же порядке, что у `roleInstructions` (`plugins/bb-plugin-orchestrator/src/roles.ts`): строка `role.mand.roleOwner` и обязательная часть архетипа идут последними, поэтому строка JSON-вердикта аудитора остаётся последней.
2. **Опись `L2`** — одна строка ключа `role.pack.docs` [new] (ru: `Материалы роли — читай инструментом orchestrator_role_doc: {files}`; en: `Role materials — read with orchestrator_role_doc: {files}`), где `{files}` — `doc_paths_json` через `, `. Абсолютных путей хоста в инструкции нет.
3. **Бюджет.** Валидатор (§4 п.1) собирает `L1` по п.1 для **обоих** каталогов (`RU` и `EN`) при `approvalMode = "auto"` (худший случай: фрагмент `role.auto.*` максимален) и требует `composedL1.length <= ROLE_INSTRUCTIONS_MAX` (`2500`), иначе отказ `role-pack-too-long` с фактической длиной и языком. Для координатора выдача — `L1 + "\n\n" + правило маршрутизации ≤ ROUTING_RULE_MAX (1500)`, итого `2500 + 2 + 1500 = 4002 <= 4096` (обрезка SDK не наступает).
4. **Справочно (на базе r34.57, `T_RU` / `createT("en")`, `approvalMode = "auto"`):** длина хвоста после тела — `orchestrator` 975 / 965, `architect` 727 / 719, `auditor` 229 / 251, `executor` 207 / 254, `researcher` 79 / 93 символов; значит, тело вместе с описью `L2` (и её `\n`) не длиннее 1525 (`orchestrator`), 1773 (`architect`), 2246 (`executor`), 2249 (`auditor`), 2407 (`researcher`). Нормативна только проверка п.3 на собранном тексте: числа меняются вместе с текстами i18n.

## 6. Выдача в `configure` и инструмент `orchestrator_role_doc`

1. **Чтение привязки.** `buildAgentConfiguration` (`plugins/bb-plugin-orchestrator/src/agent-config.ts`) получает необязательные пробы `threadRolePack(threadId)` [new] (`{ packId, rev } | undefined` из `thread_roles`) и `rolePackRevision(rev)` [new] (строка ревизии). Привязка действует, если ревизия есть, её `extends` равен `effectiveRoleId` и анти-матрёшка (§9 п.2) её не сбросила.
2. **Состав выдачи с пакетом:**
   - `tools` — `tools_json` ревизии; плюс `orchestrator_role_doc`, если `doc_paths_json` не пуст. Для `extends: orchestrator` это заменяет полный `COORDINATOR_TOOLS`; признак координатора (`delegates`) по-прежнему берётся из архетипа.
   - `skills` — как у архетипа без пакета (для координатора — `orchestrator-coordinator` при `injectInstructions` и `orchestrator-setup`; для остальных — `ROLES[extends].skills`).
   - `instructions` — при `injectInstructions = true`: `composeRolePackInstructions` с языком плагина и `approvalMode` проекта треда; для координатора — плюс `\n\n` и правило маршрутизации, как сейчас.
   - Без действующей привязки выдача прежняя, бит в бит.
3. **Регистрация.** `orchestrator_role_doc` регистрируется `bb.agents.registerTool` при старте всегда (имя должно быть известно SDK, иначе выдача с ним отклоняется целиком), а выдаётся только по п.2.
4. **Контракт `orchestrator_role_doc({ path?: string })`** [new] — только чтение:
   - вызывающий — `ctx.threadId`; его действующая привязка по п.1; нет привязки или `doc_paths_json` пуст — ошибка `role-doc-unavailable` [new];
   - без `path` — `{ ok: true, files: [...] }` — `doc_paths_json` приколотой ревизии;
   - с `path` — точное совпадение строки с элементом `doc_paths_json` (без нормализации, `..`, абсолютных путей и регистра); иначе `role-doc-not-found` [new]; совпало — `{ ok: true, path, content }` из `role_pack_files` этой ревизии;
   - файловая система хоста не читается: инструмент одинаково работает локально и на изолированных и удалённых воркерах (orchestrator §38), потому что содержимое приходит из базы сервера.

## 7. Выбор роли: RPC, настройки и меню

### 7.1 Разрешение пакета

`resolveRolePack(store, token, projectId)` [new] — синхронное чтение SQLite:
1. кандидаты — активные (`active = 1`) строки `role_packs` с `pack_id` из токена в областях `projectId` и `"*"`;
2. глобальный пакет с `extends: orchestrator` выигрывает всегда; иначе проектный перекрывает глобальный с тем же `id`;
3. результат — `{ packId, scope, revId, extends, name, description }` или `undefined`.

### 7.2 RPC (`plugins/bb-plugin-orchestrator/server.ts`, `rpcContract`)

1. **`availableRoles({ projectId, threadId })`** [new] → `{ roles: AvailableRole[] }`, где `AvailableRole` [new] — `{ token, kind: "builtin" | "pack", base, name?, description?, scope?, revId?: number, disabled?: boolean, pinned?: { rev: number; active: boolean } }`. Проект — `projectId`, иначе проект треда из `thread_facts`, иначе только глобальные пакеты. Порядок: встроенные в порядке `WINDOW_ROLE_IDS`, затем активные пакеты по `pack_id` — по одной записи на `pack_id`, ровно та, что даёт §7.1 (`scope` и `revId` = `active_rev` разрешённой строки `role_packs`). Пакет `extends: orchestrator` в списке есть, но для треда, не прошедшего условие §9, помечается `disabled: true`; любой пакет для треда с делегированием (§9 п.5) — тоже `disabled: true`. Чтение — синхронный SQLite, без CLI.
   **Токен в списке уникален** (он же ключ строки меню и значение `option`). Привязка треда (`threadId` задан, действующая привязка к ревизии `R` пакета `<id>` области `S`) отражается так:
   - активная запись с тем же токеном представляет ту же пару `(S, <id>)` (ревизия может быть старше `active_rev`) — у неё `pinned: { rev: R, active: true }`, новых записей нет;
   - активной записи с токеном `pack:<id>` нет (пакет деактивирован) — в конец списка добавляется ровно одна запись `{ token: "pack:<id>", kind: "pack", base, name, description, scope: S, revId: R }` из **приколотой** ревизии с `pinned: { rev: R, active: false }` и `disabled: true`: текущий выбор виден, но заново не выбирается;
   - активная запись с токеном `pack:<id>` есть, но представляет **другую** пару (например, приколот глобальный пакет, а проектный с тем же `id` его перекрыл, §7.1 п.2) — дополнительная запись **не** добавляется (иначе токен повторился бы), активная запись остаётся выбираемой без `pinned`; привязку треда меню показывает по `threadRole` (§7.4 п.2).
2. **`setPendingRole({ projectId, role })`** — `role`: строка; допустимы `WINDOW_ROLE_IDS` и токен пакета, разрешимый по §7.1 для `projectId` в **активный** пакет; иначе (нет пакета, `active = 0`, синтаксически неверный токен) — отказ `role-pack-not-found` [new] без записи, откатов нет. Пакет пишется парой `pending_roles.role = extends`, `pending_roles.role_pack = packId`; встроенная роль — `role_pack = NULL`.
3. **`pendingRole({ projectId })`** → `{ role: string | null, base: string | null }` [`base` new]: при строке `pending_roles` с `role_pack`, разрешимым в активный пакет, — токен `pack:<id>` и его `extends`; с `role_pack`, который больше не разрешается, — архетип из `pending_roles.role` (тот же откат, что при решении роли, §4 п.6); без `role_pack` — встроенная роль строки; без строки — `defaultRole`: встроенная роль как сейчас, токен пакета — если разрешается в активный пакет, иначе `executor`. Значит, `pendingRole` никогда не возвращает токен, которого нет в `availableRoles` того же проекта, а меню и первый ход нового чата видят одно и то же.
4. **`threadRole({ threadId })`** → `{ role, base, source, rolePackRev, rolePackActive, rolePackName }`: считается по **действующей** роли — через `effectiveRoleId` с проверкой §9 п.2, а не по сырой строке (строка `orchestrator`, сброшенная анти-матрёшкой, отдаётся как `none` с `rolePackRev: null`). `role` — токен (`pack:<id>` при действующей привязке, иначе встроенный `RoleId` или `none`), `base` [new] — действующая встроенная роль, `rolePackRev` [new] — `number | null` (`null`, если ревизии нет в базе: выдача тогда идёт по `base`, §4 п.6), `rolePackActive` [new] — `boolean | null`: `true`, если §7.1 для проекта треда разрешает токен в ту же пару `(scope, pack_id)`, что у приколотой ревизии (пакет активен и не перекрыт), иначе `false`; `null` без привязки. `rolePackName` [new] — `string | null`: `name` приколотой ревизии (`null` без привязки или без ревизии в базе). Для встроенных ролей `role` прежний.
5. **`setThreadRole({ threadId, role })`** — `role`: `WINDOW_ROLE_IDS` или токен пакета, разрешимый для проекта треда в **активный** пакет (иначе `role-pack-not-found`). Проверки по порядку: тред-помощник — `role-not-allowed` (как сейчас); токен пакета на треде с делегированием — `role-not-allowed` (§9 п.5); анти-матрёшка §9 п.1 для архетипа `orchestrator`; затем `setRoleManual(threadId, base, "ui", "owner", pack)` — привязка к **текущей активной** ревизии (явное действие владельца; новая ревизия действует со следующего хода). Событие `role.manual` получает поля `rolePack` и `rolePackRev` [new]. Метаданные треда: `pluginMetadata.role = base`, `pluginMetadata.rolePack = packId` [new] (при встроенной роли ключ `rolePack` удаляется).

### 7.3 Настройка `defaultRole`

Глобальная `defaultRole` и `projectConfigs.<proj>.defaultRole` (orchestrator §41.9 п.3) принимают дополнительно токен `pack:<id>` по `ROLE_PACK_TOKEN_RE`. Синтаксически неверный токен — прежнее `needs-configuration`. Синтаксически верный — валиден всегда; разрешение — в момент решения роли (§8), пропавший пакет — откат по §4 п.6. Проба `RoleDecisionProbes.defaultRole` возвращает `RoleId | "none" | RolePackToken` [new] `| undefined`.

### 7.4 Меню «Роль ▾» (`plugins/bb-plugin-orchestrator/app.tsx`, `RoleApprovalMenu`)

1. Список строится из `availableRoles`: встроенные роли — с прежними подписями i18n; пакеты — `name` и бейдж архетипа (`app.rolePackBadge` [new], текст — подпись архетипа), подсказка — `description`. Неактивные пакеты в список выбора не попадают; записи `disabled` — серым, без выбора.
2. **Текущий выбор** берётся из `threadRole` (окно треда) или `pendingRole` (новый чат). Встроенная роль и выбор нового чата сопоставляются со списком по токену. Привязка треда к пакету сопоставляется **по ревизии**: текущая строка — та, у которой `pinned.rev === rolePackRev` (её дают оба первых случая §7.2 п.1); токен для этого не используется, поэтому одноимённая запись другой области текущей не считается. При `rolePackActive = false` заголовок меню показывает `rolePackName`, бейдж архетипа `base` и пометку `app.rolePackInactive` [new] («пакет отключён — тред работает по своей ревизии»); если строка с `pinned.rev` в списке есть, она серая и не выбирается, если нет (третий случай §7.2 п.1), ни одна строка не отмечается текущей, а одноимённый активный пакет выбирается как обычно — выбор перепривязывает тред к его активной ревизии. Остальные роли выбираются как обычно. Если `rolePackRev` равен `null` при `base` архетипа (ревизии нет в базе), меню показывает встроенную роль `base` без пометок — так же, как идёт выдача. Ключи строк меню — токены (уникальны по §7.2 п.1).
3. Выбор вызывает `setThreadRole` (окно треда) или `setPendingRole` (новый чат) с токеном; ответ с ошибкой (`role-pack-not-found`, `role-not-allowed`) возвращает прежний выбор и показывает текст ошибки.
4. Секция «Одобрение» показывается по **архетипу** текущего выбора (`base` из `threadRole`/`pendingRole` или записи списка), в том числе для привязки к деактивированному пакету: `orchestrator` — как у встроенного координатора, `executor` с ключом задачи — как у встроенного исполнителя.
5. Без пакетов в базе меню выглядит как до r34.58.

## 8. Привязка при решении роли

1. **Хук `message.dispatch`** (`plugins/bb-plugin-orchestrator/src/roles.ts`) остаётся синхронным (только SQLite, без CLI, сети и `await`). Новая функция `decideRoleBinding(facts, probes, recordInherited)` [new] возвращает `RoleBinding` [new] `{ role, pack: { packId, rev } | null } | null` по той же ветвистой логике, что `decideRole`; `decideRole` становится тонкой обёрткой `decideRoleBinding(...)?.role ?? null` с прежней сигнатурой. `handleMessageDispatch` вызывает `record(threadId, role, pack)` — одна запись `thread_roles` с обеими колонками **до** первого `bb.agents.configure`.
2. **Ветки:**
   - делегированный тред (`originPluginId` `tasks` или `orchestrator`): проба `activeDelegationByTaskKey` возвращает `{ level, project_id, role_pack, role_pack_rev }`, решение даёт `delegationRoleBinding` (п.4);
   - помощник (`helper#<id>`) и дочерний тред по родителю — без пакета;
   - боковой чат (`sourceThreadId`, не `handoff`) — роль и привязка источника из `thread_roles`, **если наследуемая роль проходит §9 п.1 на новом треде**: для архетипа `orchestrator` (встроенного или пакета) это `parentThreadId == null`; боковой чат с родителем такую роль не наследует и идёт дальше по ветвям (ветка родителя — `executor` без пакета или `none` у родителя `none`), с журналом `orchestrator: inherited coordinator refused on child <thread>`. Прочие архетипы и `none` наследуются как сейчас;
   - преемник `bb handoff` (orchestrator §13.6) — роль и привязка исходного треда; ветка уже требует `parentThreadId == null`, и та же проверка §9 п.1 выполняется до записи; `RecordInherited` получает необязательный пятый аргумент `pack` [new]; асинхронная проверка по истории передач (`resolveHandoffRole`) копирует привязку источника тем же правилом и перед записью проверяет на преемнике все условия §9 п.1 (родитель по DTO, `byThreadId`, `helperByThreadId`, `source`); не прошёл — роль `orchestrator` с пакетом не записывается, тред остаётся с решением хука;
   - новый чат из окна (`origin = "app"`) — `pending_roles`: при `role_pack` разрешение §7.1 и привязка к активной ревизии; не разрешился — архетип из `pending_roles.role` без пакета;
   - ветки умолчания (`defaultRole`) — токен пакета разрешается по §7.1 и привязывается к активной ревизии; не разрешился — `executor` (§4 п.6).
3. **Хранилище.** `setThreadRole(threadId, role, source, pack?)` и `setRoleManual(threadId, role, actor, source, pack?)` получают необязательный параметр `pack: { packId, rev } | null` [new]; отсутствие параметра пишет `NULL` в обе колонки (§1 п.4). `ThreadRoleRow` получает поля `role_pack`, `role_pack_rev` [new]; `DelegationRow` — `role_pack`, `role_pack_rev`, `role_pack_base_sha`, `role_pack_target_url`, `role_pack_target_branch` [new].
4. **Опорная роль раунда — одна функция.** `delegationRoleBinding(row, policy, rolePackRevision)` [new] (`plugins/bb-plugin-orchestrator/src/roles.ts`, чистая и синхронная; `row` — поля `level`, `role_pack`, `role_pack_rev` строки делегирования, `rolePackRevision` — синхронное чтение ревизии по `id`) возвращает `{ role, pack: { packId, rev } | null, drift: boolean, revMissing: boolean }`:
   - без закрепления (`role_pack_rev` `NULL`) — `role = roleForLevel(level, policy)`, `pack = null` (как сейчас);
   - с закреплением и ревизией в базе — **`role = extends` закреплённой ревизии**, а не роль уровня по текущей политике; `pack = (role_pack, role_pack_rev)`; `drift = roleForLevel(level, policy) !== extends` (журнал `role-pack-level-drift`, решение не меняется);
   - ревизии нет в базе — `role = roleForLevel(level, policy)`, `pack = null`, `revMissing = true` (журнал `role-pack-rev-missing`; откат касается только выдачи, гейт путей раунда при этом отказывает, §10.3 п.1);
   - ревизия с `extends: orchestrator` (раздача её не пишет, §9 п.6; возможна только ручной правкой) — как при отсутствии ревизии, с журналом.
   Эту функцию — и только её — используют **все** места, которые по строке делегирования решают роль треда или классифицируют раунд:
   - хук первого хода (п.2, делегированный тред);
   - `finishDispatchSteps` (`plugins/bb-plugin-orchestrator/src/delegate.ts`, запись `store.setThreadRole(threadId, role, "delegate")` и метаданных `role`) и повторная попытка тех же шагов `retrySetupSteps` (шаги `thread-role` и `role-metadata`): пишут `setThreadRole(threadId, binding.role, "delegate", binding.pack)` и метаданные `{ role: binding.role, rolePack: packId }` (без пакета ключ `rolePack` удаляется). Явный `opts.role` раздачи главнее только для строки без закрепления. Поэтому запись раздачи после хука и её повтор не обнуляют привязку, записанную хуком, а пишут ту же пару;
   - сторож (`plugins/bb-plugin-orchestrator/src/watchdog.ts`): роль вердикта `r31Role` (кроме уровня `release-audit`, который всегда `release-audit`), `isAuditorDelegationRow`, выбор ветки финальной вытяжки удалённой строки и запуск цикла контрольных точек, роль следующего маршрута при перевыпуске — для строки с закреплением берут `delegationRoleBinding(...).role`, а не `levelRole(policy, row.level)` и не текущую `thread_roles.role`. Значит, после смены роли уровня в политике сторож разбирает вердикт по архетипу раунда: пакет `extends: auditor` остаётся ревью (вердикт обязателен и зачитывается), пакет `extends: executor` ревью не становится.
5. **Автоперевод координатора** (orchestrator §5.7, `plugins/bb-plugin-orchestrator/src/watchdog.ts`). Состояние `CoordinatorFailoverState` получает поле `rolePack?: { packId: string; rev: number } | null` [new]: при обнаружении оно заполняется из `thread_roles` исходного треда вместе с `role` (одно чтение строки). `finishCoordinatorFailover` пишет `setThreadRole(target, state.role, "owner", state.rolePack ?? null)` — роль и привязку одной записью; проверка «уже записано» сравнивает и роль, и пару `(role_pack, role_pack_rev)`; отметка `handoff_role:<target>`, событие `role.inherited` и метаданные треда (`{ role, rolePack }`) несут пакет. Перед записью цель проверяется условием §9 (это корневой преемник `handoff`, условие выполняется; не выполнилось — роль не пишется, перевод завершается `failed` с причиной `handoff-failed`). Ревизии пакета нет в базе — пара копируется как есть (выдача откатится по §4 п.6).

## 9. Анти-матрёшка

Координатор с пакетом не должен оказаться внутри чужой раздачи, а раздача — породить координатора.

Условие допустимости координатора (дальше — **условие §9**): `parentThreadId == null`, нет делегирования исполнителя с этим тредом (`byThreadId` / `delegationByThreadId`), нет строки помощника (`helperByThreadId`) и `thread_roles.source !== "delegate"`. Оно проверяется **до каждой записи** архетипа `orchestrator` (встроенного или пакета) в `thread_roles` и **при каждом чтении** роли для выдачи и RPC.

1. **Запись: `setThreadRole`** (RPC и CLI `role set`) для токена с архетипом `orchestrator` проверяет условие §9 по DTO треда (`bb.sdk.threads.get`; ошибка чтения — отказ) и хранилищу; иначе `OrchestratorError("role-not-allowed")`. Это сужает orchestrator §25 п.3: дочерний, делегированный тред или помощник координатором больше не становится (прочие смены ролей владельцем по orchestrator §25 не меняются).
2. **Чтение: `effectiveRoleId`** (`plugins/bb-plugin-orchestrator/src/agent-config.ts`): строка с `role = "orchestrator"` на треде, не проходящем условие §9, сбрасывается в `none` (ленивая запись `none` с обнулением привязки), а `role_pack_rev` такого треда игнорируется. Существующие исключения (автосозданный корневой координатор orchestrator §39.2, наследник `handoff` orchestrator §13.6) условию удовлетворяют и не затрагиваются. **Прежний запрет для треда чужого плагина сохраняется без изменений:** строка `orchestrator` на треде, рождённом плагином не из `userThreadPlugins`, который не является собственным корневым координатором и не наследником `handoff`, сбрасывается в `none` как сейчас (`agent-config.ts`, `effectiveRoleId`); новое условие добавляется к нему через «или», а не заменяет его. RPC `threadRole` (§7.2 п.4) и `availableRoles` считают роль тем же `effectiveRoleId`, поэтому сырой `orchestrator` на дочернем треде наружу не отдаётся.
3. **Запись при наследовании и решении роли.** `decideRoleBinding` (§8) проверяет условие §9 по фактам хука (`parentThreadId`; ветки делегирования и помощника идут раньше и роль `orchestrator` не дают) до вызова `record`; `resolveHandoffRole` и автоперевод координатора (`finishCoordinatorFailover`, §8 п.5) — по DTO и хранилищу до записи. Наследование бокового чата, преемника `handoff` или цели автоперевода, не прошедшее проверку, не пишет `orchestrator` (§8 п.2, п.5). Ветки окна (`pending_roles`) и `defaultRole` выдают `orchestrator` только корневому треду: дочерний тред до них не доходит (ветка родителя раньше).
4. **Область.** `extends: orchestrator` разрешён только в `"*"` и не перекрывается проектным пакетом (§3.3 п.2, §7.1).
5. **Пакет на делегированном треде.** `setThreadRole` с токеном пакета (любого архетипа) на треде, у которого есть строка делегирования (`store.byThreadId(threadId) != null`), — `role-not-allowed`: пакет раунда закрепляет только раздача (§1 п.6). Смена такого треда на встроенную роль или `none` разрешена, как раньше, и закрепление делегирования (а с ним гейт путей) не снимает.
6. **(Волна 2) `delegate`** с пакетом `extends: orchestrator` — отказ `role-cannot-be-delegated` [new] до вставки делегирования.

## 10. Двойной контур контроля путей коммита

### 10.1 Общие чистые функции (`plugins/bb-plugin-orchestrator/hooks/leak-scan.ts`)

1. **`matchRoleAllowedPath(path, globs)`** [new] — сегментный матчер по §3.3 п.3: путь и глоб приводятся к `NFC`, сравнение с учётом регистра; `true`, если путь совпал хотя бы с одним глобом.
2. **`isProtectedDotBbRolePath(path)`** [new] — `true`, если `path.normalize("NFC").toLowerCase()` равен `.bb/orchestrator/roles` или начинается с `.bb/orchestrator/roles/` (ловит `.BB/Orchestrator/Roles/**` и составные формы Юникода).
3. **`isCoordinatorDocPath(path)`** [new экспорт в `leak-scan.ts`] — та же логика, что у одноимённой функции в `plugins/bb-plugin-orchestrator/hooks/pre-commit` (`docs/**`, `.bb/acceptance/**`, корневые README.md, AGENTS.md, CLAUDE.md, GEMINI.md и .bb/AGENTS.md); функция хука не меняется, тест сверяет обе на общей таблице путей.
4. Разбор записей — существующий `parseRawDiffZ` (`RawDiffEntry`), статусы `A`, `M`, `T`, `D`.

### 10.2 Правило записи

`checkRolePackEntry(entry, gitMode, allowedPaths)` [new] (в `leak-scan.ts`) возвращает причину нарушения или `null`:
- режим `120000` (символическая ссылка) на любой стороне — `symlink`; `160000` (gitlink) — `gitlink`; правило действует для `docs-only` и `paths`;
- `isProtectedDotBbRolePath(path)` — `protected-role-path` (во всех режимах, включая `worktree`);
- `docs-only`: `!isCoordinatorDocPath(path)` — `outside-allowed`;
- `paths`: `!matchRoleAllowedPath(path, allowedPaths)` — `outside-allowed`;
- удаление (`D`) и смена типа (`T`) проверяются так же, как добавление и правка.

### 10.3 Серверный гейт `verifyRolePackPathsRange` [new] (`plugins/bb-plugin-orchestrator/src/role-pack-gate.ts` [new])

Вход: репозиторий сервера (`repoPath`); закрепление строки делегирования — `role_pack_rev`, `role_pack_base_sha`, `role_pack_target_url`, `role_pack_target_branch` (§2 п.1); `rev` — строка закреплённой ревизии или `undefined`; `resultSha` — полный SHA, который проверяется и который потом же записывается результатом (п.8). Выход: `{ ok: true, trustedTargetSha: string | null }` или `{ ok: false, code: "role-path-violation", violations: [{ commit, path, reason }], total }` (не больше 20 элементов в ответе, `total` — полный счёт). Причины (`reason`): `commit-forbidden`, `outside-allowed`, `protected-role-path`, `symlink`, `gitlink` (§10.2) и `unverifiable` (п.1–п.4, п.7). Все входы гейта — полные SHA и закреплённые значения строки: имена веток рабочей копии, `continue_from`, reflog, `refs/remotes/*` и записанные `fetch` ссылки гейт не читает.

1. **Закрепление — только за раундом.** Гейт вызывается для строки делегирования с `delegations.role_pack_rev != null` и берёт ревизию **только** из этой колонки (§1 п.6); `thread_roles` треда не читается. `role_pack_rev` есть, а строки `role_pack_revisions` нет — нарушение `unverifiable` (fail-closed), никакого отката к архетипу (мягкий откат §4 п.6 касается только выдачи).
2. **Якорь — неизменяемый SHA старта.** `anchor = delegations.role_pack_base_sha` (§2 п.1) — единственный источник; символическое имя повторно не разрешается. Якорь не 40-значный SHA, объекта нет, `git merge-base --is-ancestor <anchor> <resultSha>` ложно (история переписана) или у удалённой строки `remote_base_sha !== anchor` — `unverifiable`.
3. **Контролируемое чтение графа.** Все команды git гейта в `repoPath` идут в окружении Zero-Leak (orchestrator §37.12 п.1): `cleanScanGitEnv` (без унаследованных `GIT_DIR`, `GIT_CONFIG_*`, `GIT_GRAFT_FILE`, `GIT_REPLACE_REF_BASE`; `GIT_NO_REPLACE_OBJECTS=1`), аргументы `scanGitConfigArgs()` и дополнительно `-c core.commitGraph=false` (файл графа коммитов лежит в общем каталоге объектов и доступен агенту на запись; родители берутся только из самих объектов коммитов). Есть `<commonDir>/info/grafts` или `<commonDir>/shallow` (подменённые или скрытые родители) — `unverifiable`. Сбой любой команды или разбора — `unverifiable`.
4. **Доверенная цель.** `trustedTargetSha` — ответ `git ls-remote --exit-code -- <role_pack_target_url> refs/heads/<role_pack_target_branch>`, выполненный **вне репозитория**: рабочий каталог — новый пустой временный каталог, окружение — `cleanScanGitEnv` без `GIT_DIR`. Поэтому конфиг репозитория, общий с рабочими копиями исполнителей (`remote.*`, `url.*.insteadOf`, `core.sshCommand`), не читается и подменить источник агент не может; конфиг пользователя (учётные данные) читается — граница доверия та же, что у push выкладки. Ответ — ровно одна строка с 40-значным SHA, иначе цели нет. Объекта нет локально — один `git fetch --no-tags --no-write-fetch-head -- <role_pack_target_url> refs/heads/<role_pack_target_branch>` в `repoPath` в том же контролируемом окружении и повторная проверка `git cat-file -e <trustedTargetSha>^{commit}`: объект адресуется своим SHA, поэтому перенаправленный `fetch` подделать его не может, а только не доставит. Колонок цели нет, сеть или источник недоступны, ответ пуст, объекта нет — `trustedTargetSha = null`, журнал `role-pack-target-unverified`: **неподтверждённая история считается собственной** (строгий режим п.5–п.7 без исключений), отдельного отказа нет.
5. **Собственные коммиты раунда:** `O` = `git rev-list --topo-order --reverse --parents <resultSha> ^<anchor> [^<trustedTargetSha>]`. Коммиты, достижимые из `trustedTargetSha` (принесённые `git merge --ff-only origin/<база>` по разделу «Работа с git» или слиянием базовой ветки), и предки якоря собственными не считаются; **несобственный родитель** — родитель, не входящий в `O`. **Базой дерева** `B` служит `git merge-base <resultSha> <trustedTargetSha>`, если `trustedTargetSha` есть и `anchor` — его предок (`--is-ancestor anchor trustedTargetSha`); иначе `B = anchor`.
6. **`git_mode = none` — строго `resultSha === anchor`.** Любое другое значение — нарушение `commit-forbidden` (`{ commit: resultSha, path: "", reason: "commit-forbidden" }`): собственный коммит, коммит слияния, перемотка `git merge --ff-only` или `git pull` на базовую ветку, переход на другой коммит. Исключения для перемотки по доверенной цели нет: режим `none` запрещает любое движение ветки в рабочей копии, а копия раунда с пакетом создаётся прямо от якоря (§2 п.1), поэтому честный раунд заканчивается на нём. Раздача Волны 2 для раунда с `git: none` заменяет в инструкции раздел «Работа с git» и строку перемотки «Заход N» одной строкой `del.rolePackNoGit` [new] («Роль без git: не коммить, не сливать и не перематывать ветку, включая `git merge --ff-only` и `git pull`; любое движение ветки отклоняет раунд»).
7. **`docs-only`, `paths`, `worktree`** — три проверки, каждая запись — по §10.2 (в режиме `worktree` действует только `protected-role-path`):
   - **по коммитам:** каждый собственный коммит без слияния — `git diff-tree -r --root --raw -z --no-abbrev --no-renames --no-commit-id <c>`;
   - **каждый собственный коммит слияния** `M` отдельно, независимо от последующих коммитов: `git diff-tree -r --raw -z --no-abbrev --no-renames --no-commit-id <p> <M>` против **каждого несобственного родителя** `p` (сторона цели или якоря); если несобственных родителей нет (слиты две собственные линии) — против **каждого** родителя. Все записи проверяются по §10.2. Против своего родителя при наличии родителя цели слияние не сравнивается: отличия от своей стороны — это принесённое из цели, а не работа раунда. Так ловится слияние, которое при разрешении конфликта выбрало свою сторону и откатило или изменило путь, пришедший из цели (например, `.bb/orchestrator/roles/**` или путь вне `allowedPaths`), — даже если более поздний коммит этот путь восстановил и итоговое дерево совпадает с целью;
   - **итоговое дерево (всегда, со слияниями и без):** `git diff --raw -z --no-abbrev --no-renames <B> <resultSha>` — дополнительный пояс на случай, который не виден по отдельным коммитам.
8. **Момент вызова — до зачёта, на одном SHA.** Гейт решает до того, как раунд получает `done`, записанный результат (`result_sha`/`result_*`), зачёт вердикта (`reviewVerdict`, `materializeSpecReviewContractOnVerdict`) или продвижение ветки, и проверяет **тот же SHA, который затем записывается результатом**: после прохода гейта `HEAD` повторно не читается. Точки вызова (все — только при `delegations.role_pack_rev != null`, для любого уровня и архетипа, включая `auditor` и `researcher` с `git: none`):
   - **локальный финал** (`plugins/bb-plugin-orchestrator/src/watchdog.ts`, обработчик завершения раунда): `verifiedSha` — `git rev-parse HEAD` рабочей копии раунда (`deps.round.environment`), прочитанный **один раз** рядом с проверкой спеки orchestrator §35.8 п.6 и **до** каждого условного `setStatusIf(row.id, "running", "done", …)` локальной ветки — и обычной (с вердиктом), и ветки «ревью без вердикта». Вердикт ревьюера читается (`reviewerVerdict`) раньше, но засчитывается только в `setStatusIf` после прохода гейта. После `done` вызывается `collectRoundResult(finished, { verifiedSha })` [new параметр]: для строки с закреплением функция `HEAD` не читает и пишет `result_sha = verifiedSha` (ветка, счёт коммитов и признак грязной копии — относительно этого SHA). Окружение или `HEAD` не читаются — `unverifiable`;
   - **`collectRoundResult` без `verifiedSha`** (путь `cancelled` через `toCancelled` и прочие пути без локального финала): для строки с закреплением функция читает `HEAD` один раз, прогоняет гейт на этом SHA **до** `setRoundResult` и пишет его же; нарушение — результат не записывается (`result_sha` остаётся пустым, поэтому не станет `continue_from` следующего захода и не сольётся), `addSetupError(row.id, "role-path-violation", …)`;
   - **удалённый финал** (`watchdog.ts`, ветка финальной вытяжки §6.4): строка с закреплением идёт в эту ветку при **любом** архетипе — условие `r31Role !== "auditor" && r31Role !== "release-audit"` её не исключает (уровень `release-audit` пакета не бывает); порядок — чтение вердикта без зачёта, остановка контрольных точек, вытяжка с гейтом, затем `setStatusIf(…, "done", { reviewVerdict })`. Вытяжка (`pullRemoteDelegationIntoQuarantine`, `plugins/bb-plugin-orchestrator/src/remote-delegate.ts`) получает необязательное поле входа `rolePack: { revId: number; rev: RolePackRevisionRow | undefined; anchor: string; targetUrl: string | null; targetBranch: string | null } | null` [new]; для строки с закреплением `countAnchor = anchor` (а не `continueFromSha` и не `resolveRemoteContinueFromSha`):
     - **`git: none` — только проверка, без вытяжки** (`auditor`, `researcher`, `architect` с `none`): по ответу `pullSnapshot` проход — только `hasBundle = false` и `headSha === anchor` (снимок демона воркера, а не слова агента; коммит, которого нет в снимке, до сервера не доходит и результатом стать не может); иначе `commit-forbidden`. Bundle не импортируется (открытая выдача `pullId` закрывается тем же путём, что при отказе), `reserveRemotePromotion`/`commitRemotePromotion` не вызываются, `result_*` не пишется — у такого раунда результата нет, как у удалённого ревью сейчас;
     - **`docs-only`, `paths`, `worktree`:** (а) с новым bundle — после шага 2b (`collectSpecCodePathsInRange`), до шага 3 (`reserveRemotePromotion`), на `anchor..quarantineTip`, **и на контрольных точках, и на финале**; (б) **финал без нового bundle** — до `commitRemotePromotion`, на `anchor..expectedTip` (`expectedTip === anchor` — собственных коммитов нет, проход). Проверенный SHA (`quarantineTip` или `expectedTip`) — ровно тот, что продвигается и записывается результатом; (в) контрольная точка без bundle ничего не продвигает — гейт не нужен.
     Нарушение — `{ ok: false, kind: "role-path-violation", code: "role-path-violation", message, violations }` (объединение `kind` расширяется [new]); ничего не продвигается, `result_*` не пишется;
   - **`runMerge`** (`plugins/bb-plugin-orchestrator/src/merge.ts`): под блокировкой копии, сразу после повторного `assertMergeableRow` и до первого шага слияния, в репозитории координатора, по закреплению сливаемой строки и на её `result_sha`; нарушение — `OrchestratorError("role-path-violation")` с первыми путями (`mg.rolePathViolation` [new]); слияние не начинается. Ранние заходы той же задачи проверены своими гейтами: их результат становится `continue_from` только после прохода.
9. **Исход нарушения — терминальный отказ без перевыпуска.**
   - Локальный финал и финал удалённой вытяжки: в одной транзакции `addSetupError(row.id, "role-path-violation", <до 5 путей>)` и `markFailedFinal(row.id, "excluded:role-path-violation", now, ["running"])`; затем одна строка координатору `wd.rolePathViolation` [new]. Вердикт не засчитывается (`reviewVerdict` не записан, `materializeSpecReviewContractOnVerdict` не вызван). У удалённой строки дальше — как у `spec-code-violation`: остановка аренды, закрытие эпохи, освобождение слота, `fence` и уборка. Ветка транспортного сбоя (`toFailed(…, { infrastructureFailover: true })`) для этого исхода не вызывается.
   - `toFailed` (`watchdog.ts`) добавляет `role-path-violation` в списки исключений `exclBeforeGate` и `exclCode` рядом с `spec-code-violation`: если строка уже несёт этот код, автоперевыпуск (`autoFallback`), шлюз переключения удалённого узла и переход на следующий маршрут не выполняются.
   - Контрольная точка с нарушением: ничего не продвигается (`last_pulled_sha` эпохи не меняется), журнал предупреждения; решает финал (его диапазон от якоря включает те же коммиты).
10. Гейт ловит обход хука: `--no-verify`, отсутствие `BB_THREAD_ID`, недоступную базу в хуке и любые другие пути коммита.

### 10.4 Ранний барьер в хуке (`plugins/bb-plugin-orchestrator/hooks/pre-commit`, `plugins/bb-plugin-orchestrator/hooks/hook-lib.mjs`)

1. **`readThreadRole(threadId)`** возвращает дополнительно `rolePackRev`, `rolePackId`, `gitMode`, `allowedPaths` [new] — прямо из `data.db` плагина по `BB_THREAD_ID`, без угадывания проекта по `commonDir`. Источник закрепления — то же правило, что у гейта (§1 п.6): у треда есть строка `delegations` — `role_pack_rev` его **последнего** делегирования (`ORDER BY id DESC LIMIT 1`, в том числе `NULL` — пакета нет), иначе `thread_roles.role_pack_rev`; затем строка `role_pack_revisions` по этому `id`. База без колонок (старая установка) — поля `null`, как «пакета нет». Закрепление есть, а ревизии нет — предупреждение `dbUnavailable` и пропуск правил пакета (хук fail-open по orchestrator §22.1; серверный гейт в этом случае отказывает, §10.3 п.1).
2. **Один список staged-записей для всего треда с пакетом:** `git diff --cached --raw -z --no-abbrev --no-renames --diff-filter=ACDMRT` в контролируемом окружении скана (orchestrator §37.12 п.1), разбор `parseRawDiffZ`; `--find-copies-harder` и `-C` не используются. Для треда с действующим пакетом этим же списком (его путями) пользуются **все** проверки путей хука, включая встроенные: `coordinatorNoCode`/`coordinatorMixed` (orchestrator §24.1 п.4) и `specNoCode` (orchestrator §35.8 п.6) вместо `readStagedPaths()` с `--find-copies-harder`. Незатронутый исходник копии в списке не появляется, поэтому ложного отказа ни одна проверка не даёт. Для тредов без пакета хук не меняется (`readStagedPaths()` прежний).
3. **Правила и приоритет сообщений** для треда с действующим пакетом — первое сработавшее правило отказывает, остальные не проверяются:
   1. `gitMode = none` — `rolePackNoCommit` [new] для любого архетипа; для `auditor`, `researcher`, `architect` это сообщение **заменяет** `architectNoCode`, для `orchestrator` — `coordinatorNoCode`;
   2. архетип `executor`: прежние проверки места копии (`foreignCopy`: живая копия, копия координатора, чужая копия задачи) — без изменений и в прежнем порядке;
   3. режимы `120000`/`160000` в любой записи (`docs-only`, `paths`) — `rolePackMode` [new];
   4. нарушения `protected-role-path` (все режимы, включая `worktree`) и `outside-allowed` (`docs-only`, `paths`) по §10.2 — `rolePackPath` [new] со списком до 5 путей;
   5. встроенные правила путей архетипа на том же списке: `orchestrator` — `coordinatorNoCode`/`coordinatorMixed` (orchestrator §24.1 п.4); `executor` раунда спеки — `specNoCode`. Архетип `architect` с `gitMode = docs-only` безусловного `architectNoCode` не получает: действует правило `docs-only` из шага 4.
   Функции §10.1 хук берёт из соседнего модуля `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts`; модуль не загрузился — предупреждение и для треда с пакетом прежние правила архетипа на прежнем списке (хук fail-open по orchestrator §22.1; авторитетен серверный гейт §10.3).
4. **Тексты.** Новые ключи `hookPc.rolePackNoCommit`, `hookPc.rolePackPath`, `hookPc.rolePackMode` [new] добавляются в `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts`, в `PRE_COMMIT_MESSAGE_KEYS` (`plugins/bb-plugin-orchestrator/src/release.ts`) и в блок `const MESSAGES = …;` хука. Логика хука правится в самом поставляемом файле — он же исходник `renderPreCommit` (`PLUGIN_PRE_COMMIT`), который подставляет только строку `const MESSAGES = …;`: инвариант `renderPreCommit(T_RU)` побайтно равен `plugins/bb-plugin-orchestrator/hooks/pre-commit` сохраняется, а тест CR5 запускает **поставляемый** хук целиком (а не выделенную функцию) во временном репозитории с временной `data.db`.

## 11. Коды и тексты

- Коды отказов [new]: `reserved-role-id`, `symlink-forbidden`, `role-pack-invalid`, `role-pack-too-large`, `role-pack-too-long`, `role-pack-git-mode`, `role-pack-scope`, `role-pack-in-use`, `role-pack-not-found`, `role-doc-unavailable`, `role-doc-not-found`, `role-path-violation`; Волна 2: `role-level-mismatch`, `role-cannot-be-delegated`, `role-pack-base-unresolved`. Прежний `role-not-allowed` получает новые причины (§9 п.1, п.5). Причины нарушения гейта: `commit-forbidden`, `outside-allowed`, `protected-role-path`, `symlink`, `gitlink`, `unverifiable` (§10.2, §10.3). Код исключения строки — `excluded:role-path-violation` (§10.3 п.9).
- Журнал (без отказа): `role-pack-missing`, `role-pack-rev-missing`, `role-pack-level-drift` (§8 п.4), `role-pack-target-unverified` (§10.3 п.4), расхождение `extends` (§1 п.3), отказ наследования координатора дочерним тредом (§8 п.2).
- Ключи i18n [new] (`ru.ts` и `en.ts`): `role.pack.docs`, `app.rolePackBadge`, `app.rolePackInactive`, `wd.rolePathViolation`, `mg.rolePathViolation`, `hookPc.rolePackNoCommit`, `hookPc.rolePackPath`, `hookPc.rolePackMode`, `tool.roleDoc`, `tool.roleDocPath`, плюс тексты кодов отказа `rp.*` [new]; Волна 2 — `del.rolePackNoGit`.

## 12. Волна 2 (контракт; в Волне 1 не реализуется)

1. **`delegate --role <pack-id>`** (инструмент `orchestrator_delegate`: `role`). Флаг CLI принимает `<pack-id>` или токен `pack:<pack-id>`; параметр `role` инструмента — токен `pack:<pack-id>` из схемы (п.3). Перед разрешением значение нормализуется одной функцией `normalizeRolePackArg` [new]: префикс `pack:` снимается, остаток проверяется регулярным выражением `id` (§3.3), иначе `role-pack-not-found`; встроенные `RoleId` в `--role` не принимаются (роль задаёт уровень). Пакет разрешается по §7.1 для проекта задачи; жёсткий инвариант `roleForLevel(level, policy) === pack.extends`, иначе отказ `role-level-mismatch` [new] (уровень `release-audit` даёт `release-auditor`, поэтому пакет на нём невозможен); `extends: orchestrator` — `role-cannot-be-delegated` (§9 п.6); без `--level` — `defaultLevel` пакета, иначе прежнее правило. Раздача пишет одной вставкой `delegations.role_pack`, `delegations.role_pack_rev` (активная ревизия на момент раздачи), `delegations.role_pack_base_sha` (SHA фактического старта копии этого захода, разрешённый сервером для любого вида `--from` и для продолжения; копия создаётся прямо от него), `delegations.role_pack_target_url` и `delegations.role_pack_target_branch` (§2 п.1); SHA старта не разрешился — отказ `role-pack-base-unresolved` [new] до вставки. Для `git: none` раздел «Работа с git» инструкции заменяется строкой `del.rolePackNoGit` [new] (§10.3 п.6). Перевыпуск сторожа (orchestrator §5.4) наследует все пять колонок, новый заход (`delegate` той же задачи) берёт пакет, якорь и цель заново.
   **Смена политики после раздачи.** Инвариант п.1 проверяется только в момент раздачи. Дальше опорной ролью раунда служит `extends` закреплённой ревизии, а не текущая политика: первый ход, шаги раздачи и сторож берут её из `delegationRoleBinding` (§8 п.4, журнал `role-pack-level-drift` при расхождении), гейт путей читает закрепление (§10.3 п.1), а гейт ревью выкладки засчитывает строку с пакетом, только если **одновременно** уровень по текущей политике имеет роль `auditor` и `extends` закреплённой ревизии равен `auditor` ([orchestrator-release.md](orchestrator-release.md) §2 шаг 1, r11.27); ревизии нет в базе — не засчитывается. Значит, после смены роли уровня между `delegate` и `release` пакет `extends: executor` ревью не становится, а пакет `extends: auditor` на уровне, ставшем исполнительским, перестаёт засчитываться. Тест Волны 2: раздача пакета `auditor`, смена `levels.<lvl>` в политике, проверка первого хода и гейта ревью.
2. **`policy.levels.<lvl>.rolePack`** [new] — пакет по умолчанию для уровня; правило валидации политики: пакет должен разрешаться в глобальной области (или в слое `projectConfigs` проекта) и удовлетворять инварианту п.1; явный `--role` главнее.
3. **Реклама `L0`.** Список доступных пакетов попадает к координатору не в текст правила маршрутизации (0 символов из `ROUTING_RULE_MAX`), а в схему параметра `role` инструмента `orchestrator_delegate` через `PluginAgentToolSelection` [new] (`enum` токенов и `description` с `name` пакетов) — по одной выдаче `configure`. Требует версии SDK с этим типом в `PluginAgentConfiguration.tools`.
4. **CLI `bb orchestrator role`**: `set <thread> <token|none>` (как RPC `setThreadRole`, анти-матрёшка §9 п.1; для агентов — по-прежнему только `none`, orchestrator §25 п.4), `presets`, `list [--project]`, `show <id>`, `new <id> --extends <arch>` (заготовка папки), `validate <dir>`, `install <dir> [--project <id>]` (только локальная папка: без `tar`, архивов и `git clone`), `export <id> <dir>`, `remove <id> [--force]` (деактивация §4 п.5), `doc <id> [<path>]`. Мутации — только владелец (гейт orchestrator §23).
5. **Встроенные пресеты** — папки `plugins/bb-plugin-orchestrator/role-presets/<id>/` [new] в формате §3: `spec-writer`, `qa-tester`, `devops-engineer`, `security-auditor`, `ux-auditor`, `business-analyst`, `marketer`, `seo-specialist`; ставятся только явной командой (`source_kind = preset`), каждый проходит валидатор §4 в тестах.

## 13. Совместимость и что не меняется

- Без строк в `role_packs` поведение r34.57 бит в бит: выдача `configure`, тексты ролей, RPC для встроенных ролей, меню, хук и гейты.
- Сужения, которые меняют поведение и для встроенных ролей: дочерний, делегированный тред или помощник не становится координатором ни через `setThreadRole`, ни наследованием бокового чата с родителем (§8 п.2, §9).
- Не меняются: `RoleId`, `ROLE_IDS`, `WINDOW_ROLE_IDS`, `PICKABLE_ROLE_IDS`, `ROLES`, `roleForLevel`, `roleInstructions` для встроенных ролей, `roleTexts`, `handoffPath`, правило маршрутизации, отбор ревью выкладки по уровню с ролью `auditor` (уточнение — [orchestrator-release.md](orchestrator-release.md) r11.27), записи миграций `0..81`.
- Пакеты не дают агенту новых прав: инструменты — подмножество архетипа, пути коммита — сужение архетипа, хвост безопасности архетипа неснимаем.

## 14. Тесты

**Волна 1** (номера критериев — договор [PLUG-539](acceptance/PLUG-539.md)):
- `plugins/bb-plugin-orchestrator/tests/role-packs.test.ts` [new] — валидатор, компилятор, идемпотентность, бюджет, разрешение, деактивация, выдача, `orchestrator_role_doc`, RPC, анти-матрёшка, привязка в хуке;
- `plugins/bb-plugin-orchestrator/tests/role-pack-gate.test.ts` [new] — `matchRoleAllowedPath`, `isProtectedDotBbRolePath`, `checkRolePackEntry`, `computeRolePackContentSha256`, `verifyRolePackPathsRange` на временных репозиториях (с голым репозиторием, URL которого закреплён в `role_pack_target_url`, для `ls-remote`), точки вызова в `watchdog`, `remote-delegate`, `merge` с проверкой статуса строки, `result_sha` (равен проверенному SHA), зачёта вердикта и отсутствия перевыпуска; `delegationRoleBinding` в `finishDispatchSteps`, `retrySetupSteps`, стороже и автопереводе координатора;
- дополнения в `plugins/bb-plugin-orchestrator/tests/delegate.test.ts` и `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts` (сохранение привязки раздачей, классификация строки по закреплённому архетипу, автоперевод координатора), `plugins/bb-plugin-orchestrator/tests/migrations.test.ts` (включая единственную правку утверждения миграции `81`, §2 п.5), `plugins/bb-plugin-orchestrator/tests/pre-commit.test.ts`, `plugins/bb-plugin-orchestrator/tests/i18n.test.ts`, `plugins/bb-plugin-orchestrator/tests/agent-config.test.ts`, `plugins/bb-plugin-orchestrator/tests/roles.test.ts`.

**Волна 2:** `delegate --role`, `rolePack` в политике, схема через `PluginAgentToolSelection`, CLI, пресеты — отдельный договор приёмки.

## Новые сущности

- Файлы: `docs/specs/orchestrator-custom-roles.md`, `docs/adr/0083-orchestrator-custom-role-packs.md`, `docs/specs/acceptance/PLUG-539.md`, `plugins/bb-plugin-orchestrator/src/role-packs.ts`, `plugins/bb-plugin-orchestrator/src/role-pack-gate.ts`, `plugins/bb-plugin-orchestrator/tests/role-packs.test.ts`, `plugins/bb-plugin-orchestrator/tests/role-pack-gate.test.ts`; Волна 2 — каталог `plugins/bb-plugin-orchestrator/role-presets/`.
- Таблицы и индекс миграции `82`: `role_packs`, `role_pack_revisions`, `role_pack_files`, `role_pack_revisions_content_idx`; колонки `role_pack`, `role_pack_rev`, `role_pack_base_sha`, `role_pack_target_url`, `role_pack_target_branch`; поля `content_sha256`, `active_rev`, `source_kind`, `default_level`, `git_mode`, `allowed_paths_json`, `tools_json`, `body_markdown`, `doc_paths_json`, `rel_path`, `rev_id`, `pack_id`.
- Функции и типы: `validateRolePackDir`, `installRolePackRevision`, `deactivateRolePack`, `resolveRolePack`, `composeRolePackInstructions`, `decideRoleBinding`, `RoleBinding`, `RolePackCompiled`, `RolePackIssue`, `RolePackToken`, `ROLE_PACK_TOKEN_RE`, `AvailableRole`, `threadRolePack`, `rolePackRevision`, `matchRoleAllowedPath`, `isProtectedDotBbRolePath`, `checkRolePackEntry`, `verifyRolePackPathsRange`, `compileRolePackFiles`, `computeRolePackContentSha256`, `delegationRoleBinding`, `RolePackRevisionRow`; Волна 2 — `normalizeRolePackArg`; экспорт `isCoordinatorDocPath` из `leak-scan.ts`.
- Поля и параметры: `packId`, `rolePackRev`, `rolePackId`, `gitMode`, `allowedPaths`, `rolePack`, `rolePackActive`, `pinned`, `disabled`, `base`, `anchor`, `targetUrl`, `targetBranch`, `trustedTargetSha`, `verifiedSha`, `isThreadLive`, `rolePackName`, `revId`, `violations`, `composedL1`, `extends`, `defaultLevel`, `revMissing`, `drift`.
- RPC и инструмент: `availableRoles`, `orchestrator_role_doc`; Волна 2 — `PluginAgentToolSelection` (тип SDK), настройка `rolePack` уровня политики.
- Ключи i18n: `role.pack.docs`, `app.rolePackBadge`, `app.rolePackInactive`, `wd.rolePathViolation`, `mg.rolePathViolation`, `hookPc.rolePackNoCommit`, `hookPc.rolePackPath`, `hookPc.rolePackMode`, `rolePackNoCommit`, `rolePackPath`, `rolePackMode`, `tool.roleDoc`, `tool.roleDocPath`; Волна 2 — `del.rolePackNoGit`.
- Коды Волны 2: `role-pack-base-unresolved`.
- Пресеты Волны 2: `spec-writer`, `qa-tester`, `devops-engineer`, `security-auditor`, `ux-auditor`, `business-analyst`, `marketer`, `seo-specialist`.
