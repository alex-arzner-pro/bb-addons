# Договор приёмки PLUG-541

Обновить пользовательскую документацию Custom Role Packs v2 по принятым [спецификации пакетов ролей r1.1](../orchestrator-custom-roles.md), [§42 спецификации оркестратора r34.59](../orchestrator.md) и [ADR-0083](../../adr/0083-orchestrator-custom-role-packs.md). Для этой документной задачи применяется флаг выкладки `--no-adr`.

## Область

Только `plugins/bb-plugin-orchestrator/README.md` и `plugins/bb-plugin-orchestrator/README.ru.md`.

## Критерии приёмки

- **D1. Встроенные роли и CLI.** В разделах `## Roles` и `## Роли` перечислена встроенная роль `architect`. Описание CLI охватывает подкоманды управления пакетами и сохраняет синтаксис `role set <thread> <role|pack:id|none>`.
- **D2. Пакеты ролей в обеих версиях.** Сразу после раздела о ролях идут симметричные главы `## Custom Role Packs (§42)` и `## Кастомные пакеты ролей (§42)`. Они описывают YAML-шапку `ROLE.md`, материалы в `references/` и `templates/`, чтение по запросу через `orchestrator_role_doc` и бюджет L1 до 2500 символов. Таблицы содержат все восемь пресетов с архетипом, режимом Git, уровнем по умолчанию и назначением. Быстрый старт охватывает `role presets`, `role install`, `role new`, `role validate`, `role export --dir`, `role list`, `role show`, `role doc`, `role remove`, выбор пакета в меню «Роль ▾» / «Role ▾», `delegate --role` и `policy.levels.<level>.rolePack`. Главы объясняют неизменяемые ревизии в SQLite, правило `owner-only` для мутаций, анти-матрёшку для `extends: orchestrator` и проверку путей в `pre-commit` и на сервере через `verifyRolePackPathsRange` перед приёмкой и слиянием.
- **D3. Соответствие реализации.** Флаги, коды, поля, имена и режимы сверены с `plugins/bb-plugin-orchestrator/src/role-cli.ts`, [plugins/bb-plugin-orchestrator/role-presets/\*/ROLE.md](../../../plugins/bb-plugin-orchestrator/role-presets/) и `docs/specs/orchestrator-custom-roles.md`. Ссылки [../../docs/specs/orchestrator-custom-roles.md](../orchestrator-custom-roles.md) и [../../docs/adr/0083-orchestrator-custom-role-packs.md](../../adr/0083-orchestrator-custom-role-packs.md) из обоих README ведут на существующие файлы.
- **D4. Zero-Leak и границы диффа.** В изменениях нет внутренних хостов, стендов, адресов, портов, путей домашних каталогов, реальных идентификаторов тредов и проектов или упоминаний сторонних проектов. `git diff --check` проходит, проверка gitleaks даёт 0 находок. В `docs/**` добавлен только этот договор. Код и тесты не менялись.
