# Договор приёмки — `orchestrator`: `postPublish` в обычной копии не отказывает из-за пересобранных хостом артефактов сборки (PLUG-525)

- **Вид работы:** смена поведения (исправление). Нормативный текст обновлён до кода: `docs/specs/orchestrator.md` — ревизия `34.51`, `docs/specs/orchestrator-release.md` — ревизия `11.24`.
- **Нормативный текст:** `docs/specs/orchestrator.md` §22.3 (п.3 и шаг (2.5), пп.1–6), §24.1 п.3 («Шаг копии»), §24.1 п.7 5) («Точечный сброс отслеживаемых артефактов сборки перед ff») и п.7 6) («Копия без маркера»); `docs/specs/orchestrator-release.md` §2 п.2 (проверка (3) `pp.copyDirty`), §9.
- **ADR:** [ADR-0077](../../adr/0077-postpublish-non-live-build-artifacts.md) [new].
- **Область кода:** `plugins/bb-plugin-orchestrator/src/release.ts`, функция `runPostPublish`, шаг копии до `git merge --ff-only`:
  - вынести предикат `isBuildArtifactPath` [new] (`parts.includes("dist") || parts.at(-1) === "build-info.json"`) из ветки `if (isLive)` в функцию модуля;
  - вычислять `incoming` (`git diff --name-only HEAD..origin/<target>`) сразу после проверки (2), до шага (2.5);
  - при `isLive === false` сбрасывать `overlappingArtifacts` [new] и исключать из `trackedDirty` строки ` M` артефактов сборки (orchestrator §22.3 шаг (2.5) п.4).
- **Не менять:** ветку `isLive === true` (сброс всех изменённых артефактов, подсчёт всех строк `git status --porcelain -uno`); правило `untrackedOverlap`; порядок проверок (1) → `fetch` → (2) → (2.5) → (3) → `ff`; ключи и тексты `pp.*` в каталогах i18n; права, токен и окно записи живой копии; настройки, события и схему БД.
- **Область тестов:** `plugins/bb-plugin-orchestrator/tests/release.test.ts` — новые тесты `PLUG-525 (M1) …` — `PLUG-525 (M3) …` [new] рядом с тестами `§22.3: …`; регрессия — все тесты `§22.3: …` того же файла, тест «§24.1 п.7.6: точечный сброс артефактов сборки перед ff — dist/ сброшен, copyDirty по src сохранён» в `plugins/bb-plugin-orchestrator/tests/boundaries.test.ts` и весь набор `plugins/bb-plugin-orchestrator/tests/*.test.ts`.
- **Вне области:** сборка плагинов сервером BB и `bb plugin build`; отказ от коммита `dist/`; `live-checkout setup`; другие плагины и ядро BB.

## Контракт изменения

1. **Предикат и входящий дифф (§22.3 шаг (2.5) пп.1–2).** `isBuildArtifactPath(path)` истинно, если среди сегментов пути есть `dist` или последний сегмент — `build-info.json`. Множество `incoming` вычисляется один раз до шага (2.5) и служит и сбросу, и `untrackedOverlap`.
2. **Живая копия — 1-в-1 (§22.3 шаг (2.5) п.3, §24.1 п.7 5)).** При маркере `.bb-live-checkout` сбрасываются все пути из `git diff --name-only HEAD`, удовлетворяющие `isBuildArtifactPath`; `trackedDirty` — все строки `git status --porcelain -uno`; строка журнала «сброс артефактов сборки (<n>): <пути>» как раньше.
3. **Обычная копия — сброс по пересечению (§22.3 шаг (2.5) п.4).** Без маркера сбрасываются одной командой `git restore --source=HEAD --staged --worktree -- …` только пути из `git diff --name-only HEAD`, удовлетворяющие `isBuildArtifactPath` и входящие в `incoming` (та же строка журнала, если список непуст). Прочие изменённые артефакты на диске не меняются.
4. **Подсчёт грязи и fail-closed (§22.3 шаг (2.5) п.4).** `trackedDirty` не считает строку `git status --porcelain -uno` только при коде статуса ровно ` M` и пути без кавычек, удовлетворяющем `isBuildArtifactPath`. Любая правка вне артефактов сборки, любой другой статус несброшенного артефакта и `untrackedOverlap` дают `pp.copyDirty` с числом `trackedDirty + untrackedOverlap`, без `ff` и без перезагрузок.

## Критерии приёмки (`M1..M4`)

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| M1 | **Непересекающиеся артефакты соседнего плагина в обычной копии (§22.3 шаг (2.5) п.4):** копия `postPublish.checkout` без маркера `.bb-live-checkout`; в ней изменены без индекса отслеживаемые `plugins/plug-a/dist/app.js` и `plugins/plug-a/dist/app.meta.json` [new] (статус ` M`); релиз меняет `plugins/plug-b/src/index.ts` и `plugins/plug-b/dist/server.js` [new] → `git merge --ff-only` выполнен, строки «незакоммиченные правки» в итоге нет, `HEAD` копии равен новому SHA `origin/<цель>`, перезагрузка плагинов вызвана; содержимое `plugins/plug-a/dist/app.js` [new] на диске — локальное, оба файла `plug-a` по-прежнему ` M`; команда `git restore` не вызывалась (нет строки журнала «сброс артефактов сборки») | `plugins/bb-plugin-orchestrator/tests/release.test.ts`: `PLUG-525 (M1) …` [new] | `ok` |
| M2 | **Пересекающиеся артефакты публикуемого плагина в обычной копии (§22.3 шаг (2.5) п.4):** в той же копии изменены `plugins/plug-b/dist/app.meta.json` и `plugins/plug-b/dist/build-info.json` [new]; релиз меняет `plugins/plug-b/dist/app.meta.json` [new] → до `ff` сброшен только `app.meta.json` (строка журнала «сброс артефактов сборки (1): …app.meta.json» [new] без `build-info.json`), `git merge --ff-only` проходит, содержимое `plugins/plug-b/dist/app.meta.json` [new] равно версии из релиза, `build-info.json` остаётся ` M` с локальным содержимым, `pp.copyDirty` нет | `plugins/bb-plugin-orchestrator/tests/release.test.ts`: `PLUG-525 (M2) …` [new] | `ok` |
| M3 | **Fail-closed на исходниках, индексированных и иных статусах (§22.3 шаг (2.5) п.4, правило не ослаблено):** в обычной копии по отдельности: (а) изменён `plugins/plug-a/src/app.tsx` [new], не входящий в релиз; (б) `git add` изменённого `plugins/plug-a/dist/app.js` [new] вне релиза (статус `M `); (в) удалён без индекса `plugins/plug-a/dist/app.meta.json` [new] вне релиза (статус ` D`) → каждый раз итог «в копии незакоммиченные правки (1 файлов) — новая версия не загружена», `HEAD` копии не сдвинулся, перезагрузок нет; (г) случай (а) вместе с ` M` у `plugins/plug-a/dist/app.js` [new] → отказ с числом `1` (артефакт в подсчёт не входит). Существующие тесты `§22.3: …` (включая неотслеживаемый файл из входящего диффа) и тест живой копии «§24.1 п.7.6: точечный сброс артефактов сборки перед ff …» проходят без изменения проверок | `plugins/bb-plugin-orchestrator/tests/release.test.ts`: `PLUG-525 (M3) …` [new]; `plugins/bb-plugin-orchestrator/tests/boundaries.test.ts` | `ok` |
| M4 | **Полная проверка и гигиена публичного репозитория:** `npm run typecheck` и полный набор тестов плагина (`NODE_ENV=test`) проходят; `spec_review` и ревью кода — `OK`, аудит выкладки — одобрение; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов, трейлеров соавторства | `npm run typecheck` и `npm test` в `plugins/bb-plugin-orchestrator`; `git diff --check`, `gitleaks` (раздел «Как проверять») | код `0`, `0` находок |

Пути `plugins/plug-a/**` и `plugins/plug-b/**` — синтетические файлы фикстуры теста во временном репозитории, а не плагины этого репозитория.

После выкладки в основную ветку (не проверка исполнителя): перезагрузить `orchestrator` на стендах.

## Новые сущности

- `isBuildArtifactPath` — предикат артефакта сборки в `plugins/bb-plugin-orchestrator/src/release.ts` (вынесен из ветки живой копии).
- `overlappingArtifacts` — список изменённых артефактов сборки, входящих в `incoming`, для сброса в обычной копии.
- Документы: `docs/adr/0077-postpublish-non-live-build-artifacts.md` и `docs/specs/acceptance/PLUG-525.md` (этот договор).

Новых полей, колонок, миграций, настроек, событий, ключей `plugin_meta` и каталогов i18n задача не добавляет.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
NODE_ENV=test node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/release.test.ts
NODE_ENV=test npm test
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: тесты `M1–M3` и все существующие наборы проходят со статусом `ok`; `npm run typecheck`, `git diff --check` и `gitleaks` возвращают код `0`.
