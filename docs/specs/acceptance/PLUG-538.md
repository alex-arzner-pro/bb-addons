# Договор приёмки — `orchestrator`: безопасные встроенные языковые драйверы `userdiff` git в `check-attr` (`pre-commit` и `scanReleaseRange`) (PLUG-538)

- **Вид работы:** смена поведения (исправление ложных отказов скана без ослабления fail-closed). Нормативный текст обновлён до кода: `docs/specs/orchestrator.md` — ревизия `34.57`, `docs/specs/orchestrator-release.md` — ревизия `11.26`.
- **Нормативный текст:** `docs/specs/orchestrator.md` §37.11 п.2 (абзац «Встроенные языковые драйверы `userdiff`»), §37.14; `docs/specs/orchestrator-release.md` §4 «Атрибуты git не прячут строки от шагов 4 и 7».
- **ADR:** [ADR-0081](../../adr/0081-orchestrator-safe-builtin-userdiff-drivers.md) [new].
- **Область кода:**
  - `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts` — экспорт `BUILTIN_USERDIFF_DRIVERS` [new], `isBuiltinUserdiffDriver` [new], `userdiffDriverConfigRegex` [new];
  - `plugins/bb-plugin-orchestrator/hooks/pre-commit` — ветка `attrs.diff` проверки `check-attr`: закрытый список, мемоизированный `git config --null --get-regexp` через `scanCfgArgs` + `scanEnv`, отказ `failScan("patchFailed", …)` при коде вне `{0, 1}`, сигнале, таймауте или ошибке запуска; словарь `const MESSAGES = …;` не меняется;
  - `plugins/bb-plugin-orchestrator/src/scan.ts` — та же ветка в `scanReleaseRange` (общий запуск git с `scanGitConfigArgs()` и `cleanScanGitEnv`), `throw new OrchestratorError("scan-failed", …)` при сбое проверки.
- **Не менять:** §37.11 п.1 (`unsafeGitattributes`, находки `attributesUnsafe` / `gitattributes-unsafe`), безусловную находку при `filter` не `unspecified`, безусловную находку для `diff=unset`, `diff=binary`, `diff=default` и любого имени вне `BUILTIN_USERDIFF_DRIVERS` [new], проверку полноты патча §37.12 п.2 (`parsePatchWithCompleteness`, `patchHidden` / `patch-hides-content`), контролируемое окружение §37.12 п.1 (`SCAN_GIT_CONFIG`, `SCAN_DIFF_FLAGS`, `SCAN_LOG_FLAGS`, `cleanScanGitEnv`), словарь `const MESSAGES = …;` хука, ключи i18n (`scan.attributeHides`, `scan.gitattributesUnsafe`), запуск `gitleaks git`, bootstrap §37.4.
- **Область тестов:** новые тесты `PLUG-538 (U…) …` [new] в `plugins/bb-plugin-orchestrator/tests/leak-scan.test.ts`, `plugins/bb-plugin-orchestrator/tests/pre-commit.test.ts`, `plugins/bb-plugin-orchestrator/tests/scan.test.ts`, `plugins/bb-plugin-orchestrator/tests/release.test.ts`, `plugins/bb-plugin-orchestrator/tests/i18n.test.ts`; регрессия — весь набор `plugins/bb-plugin-orchestrator/tests/*.test.ts` (в том числе `plugins/bb-plugin-orchestrator/tests/zero-leak-gate.test.ts` и `plugins/bb-plugin-orchestrator/tests/git-hook.test.ts`).
- **Вне области:** расширение списка драйверов, разбор значений ключей `diff.<драйвер>.*`, отключение системного файла атрибутов, смена правил `filter` и коммитируемых `.gitattributes`, ядро BB и другие плагины.

## Контракт изменения

1. **Закрытый список и хелперы (§37.11 п.2).** `BUILTIN_USERDIFF_DRIVERS: ReadonlySet<string>` [new] — ровно 26 имён в нижнем регистре: `ada`, `bash`, `bibtex`, `cpp`, `csharp`, `css`, `dts`, `elixir`, `fortran`, `fountain`, `golang`, `html`, `java`, `kotlin`, `markdown`, `matlab`, `objc`, `pascal`, `perl`, `php`, `python`, `ruby`, `rust`, `scheme`, `swift`, `tex` [new]; `unset`, `binary`, `default` не входят. `isBuiltinUserdiffDriver(driver: string): boolean` [new] возвращает `BUILTIN_USERDIFF_DRIVERS.has(driver)`. `userdiffDriverConfigRegex(driver: string): string` [new] для имени вне списка бросает `Error`, иначе возвращает `` `^diff\\.${driver}\\.(binary|command|textconv)$` `` (то есть строку `^diff\.swift\.(binary|command|textconv)$` для `swift`).
2. **Порядок проверки (§37.11 п.2).** Для записи `A`/`M`/`T` с режимом новой стороны не `160000`, у которой `filter` равен `unspecified`, а `attrs.diff` не `unspecified` и не `set`: blob новой стороны (`readStagedBlobHead` в хуке, `readBlob` в `scanReleaseRange`) не текстовый по `isGitTextBlob` — находки нет, `git config` не вызывается; имя вне списка — находка сразу, без `git config`; имя из списка — `git config --null --get-regexp <userdiffDriverConfigRegex(attrs.diff)>` в окружении §37.12 п.1.
3. **Коды возврата.** `1` без сигнала, таймаута и ошибки запуска — `hasUnsafeOverride = false` [new], находки нет; `0` — `hasUnsafeOverride = true`, находка `attributesHide` (хук, `путь → diff=<драйвер>`) / `ScanFinding { category: 1, rule: "attribute-hides-content", severity: "block" }` (шаги 4 и 7); любой иной код (например `128`), сигнал, таймаут, ошибка запуска — `failScan("patchFailed", …)` в хуке, `OrchestratorError("scan-failed", …)` в `scanReleaseRange`. Вывод `git config` не печатается и не попадает в сообщения.
4. **Мемоизация.** `Map<string, boolean>` по имени драйвера — на один запуск хука и на один вызов `scanReleaseRange`; между запусками и между шагами 4 и 7 не переносится; сбой не запоминается.

## Критерии приёмки (`U1..U5`)

Фикстуры: временные git-репозитории (как в существующих тестах `pre-commit`, `scan` и `release`), синтетические секреты — только импортом из `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` во время выполнения (`SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN` для настоящего `gitleaks`, `LEAK_GHP_SECRET` для шаблона плагина), без длинных литералов токенов. Атрибуты задаются через `$GIT_DIR/info/attributes` и отдельно через `core.attributesFile` (системный файл атрибутов машины тест не трогает). Подсчёт вызовов `git config` — обёртка `git` в `PATH` для хука и заглушка `CmdRunner` для `scanReleaseRange`; обёртка передаёт остальные вызовы настоящему `git`.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| U1 | **Встроенные драйверы без опасных ключей проходят, секрет ловится (§37.11 п.2):** при `info/attributes` и отдельно `core.attributesFile` с `*.swift diff=swift`, `*.m diff=objc`, `*.mm diff=objc` и без ключей `diff.swift.*`/`diff.objc.*`: (1) чистые текстовые `.swift` и `.m` проходят хук, `scanReleaseRange` (шаги 4 и 7) и `release`; (2) `.swift` с синтетическим секретом отклоняется именно находкой секрета (`leak-scan` и `gitleaks`), без `attributesHide` / `attribute-hides-content`, в обоих контурах | `plugins/bb-plugin-orchestrator/tests/pre-commit.test.ts`, `plugins/bb-plugin-orchestrator/tests/scan.test.ts`, `plugins/bb-plugin-orchestrator/tests/release.test.ts`: `PLUG-538 (U1) …` [new] | `ok` |
| U2 | **Опасный ключ конфигурации — находка (§37.11 п.2):** при `*.swift diff=swift` и каждом из ключей `diff.swift.binary`, `diff.swift.command`, `diff.swift.textconv` по отдельности, а также через `include.path`, в форме `[DIFF "swift"] BINARY = true`, в беззначной форме `[diff "swift"]` + строка `binary` и со значением `false` — текстовый `.swift` даёт `attributesHide` в хуке и `attribute-hides-content` (`category: 1`, `severity: "block"`) на шагах 4 и 7 `scanReleaseRange`; `release` — `release-refused` | `plugins/bb-plugin-orchestrator/tests/pre-commit.test.ts`, `plugins/bb-plugin-orchestrator/tests/scan.test.ts`, `plugins/bb-plugin-orchestrator/tests/release.test.ts`: `PLUG-538 (U2) …` [new] | `ok` |
| U3 | **Без ослаблений, fail-closed и мемоизация (§37.11 п.2):** `* -diff`, `*.txt binary`, `diff=binary`, `diff=default`, `diff=fixture`, `diff=custom`, `diff=Swift` и `filter=lfs` на текстовом blob — `attributesHide` / `attribute-hides-content`, как до r34.57, и 0 вызовов `git config` для этих путей; двоичный blob с `diff=swift` — 0 вызовов `git config`; `git config` с кодом `128` (и отдельно сигнал, таймаут, ошибка запуска) — `patchFailed` в хуке и `OrchestratorError("scan-failed")` в `scanReleaseRange`, коммит не создан, выкладка не идёт; коммит из 50 файлов `.swift` — ровно 1 вызов `git config --get-regexp` для `swift` за запуск хука и за вызов `scanReleaseRange`. Хелперы: `BUILTIN_USERDIFF_DRIVERS` — ровно 26 имён контракта п.1; `isBuiltinUserdiffDriver` — `false` для `Swift`, `SWIFT`, ` swift`, `unset`, `binary`, `default`, пустой строки; `userdiffDriverConfigRegex` бросает `Error` для `Swift`, `fixture`, `.*`, `x|y` | `plugins/bb-plugin-orchestrator/tests/leak-scan.test.ts`, `plugins/bb-plugin-orchestrator/tests/pre-commit.test.ts`, `plugins/bb-plugin-orchestrator/tests/scan.test.ts`: `PLUG-538 (U3) …` [new] | `ok` |
| U4 | **Тексты и установка хука не меняются:** `renderPreCommit(T_RU)` побайтно равен `plugins/bb-plugin-orchestrator/hooks/pre-commit`; `syncInstalledGateHooks(hooksDir, T_RU)` атомарно обновляет установленные `pre-commit` и `leak-scan.ts` до побайтных копий и при повторном вызове возвращает `false` | `plugins/bb-plugin-orchestrator/tests/i18n.test.ts`: `PLUG-538 (U4) …` [new] | `ok` |
| U5 | **Регрессия и публикация:** `npm run typecheck` — код `0`; полный `NODE_ENV=test npm test` в `plugins/bb-plugin-orchestrator` зелёный, существующие тесты §37.11–§37.12 проходят без изменения проверок; `git diff --check` чистый; `gitleaks` — `0` находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов, трейлеров соавторства; `spec_review` — `OK`, ревью кода — `OK`; публикация в `origin/main` через `bb orchestrator release` | `npm run typecheck` и `npm test` в `plugins/bb-plugin-orchestrator`; `git diff --check`, `gitleaks` (раздел «Как проверять») | `ok`, код `0`, `0` находок |

## Новые сущности

- `BUILTIN_USERDIFF_DRIVERS`, `isBuiltinUserdiffDriver`, `userdiffDriverConfigRegex` — экспорты `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts`.
- `hasUnsafeOverride` — результат проверки конфигурации драйвера (значение кэша `Map<string, boolean>`) в хуке и в `scanReleaseRange`.
- Файлы: `docs/adr/0081-orchestrator-safe-builtin-userdiff-drivers.md`, `docs/specs/acceptance/PLUG-538.md` (этот договор).

Новых настроек, колонок, миграций, событий, ключей `plugin_meta` и строк i18n задача не добавляет.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
NODE_ENV=test node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/leak-scan.test.ts tests/pre-commit.test.ts tests/scan.test.ts tests/release.test.ts tests/i18n.test.ts tests/zero-leak-gate.test.ts tests/git-hook.test.ts
NODE_ENV=test npm test
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: тесты `U1–U5` и все существующие наборы проходят со статусом `ok`; `npm run typecheck`, `git diff --check` и `gitleaks` возвращают код `0`.
