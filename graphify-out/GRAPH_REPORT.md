# Graph Report - github-v2  (2026-12-03)

## Corpus Check
- 29 files · ~153,927 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 42 file(s) not represented in the graph (top: (none) 30, .LICENSE 2, .xml 2)

## Summary
- 776 nodes · 1839 edges · 33 communities (29 shown, 4 thin omitted)
- Extraction: 92% EXTRACTED · 8% INFERRED · 0% AMBIGUOUS · INFERRED: 155 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `a01efa44`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- startApp
- MainActivity
- interface.py
- model_module
- crypto_module
- sync_ui_module
- storage_module
- drive_module
- web-worker-browser.mjs
- leave_editor
- app_module
- files
- updates_module
- launcher.py
- cloud_browser_module
- desktop_self_test.py
- app.js
- safe
- build_editor
- category_list_module
- build-android.py
- error
- subprocess
- package-release.py
- add_extra_field
- apply_theme
- Защита и ограничения 2.0.0
- change_entries
- Password Manager 2.0.0
- RELEASE_STATUS.md
- 44a22533e725-LICENSE.md
- THIRD_PARTY_NOTICES.md

## God Nodes (most connected - your core abstractions)
1. `app_module()` - 112 edges
2. `startApp()` - 95 edges
3. `model_module()` - 50 edges
4. `crypto_module()` - 44 edges
5. `storage_module()` - 39 edges
6. `sync_ui_module()` - 36 edges
7. `sync_module()` - 32 edges
8. `errors_module()` - 30 edges
9. `sync_state_module()` - 28 edges
10. `leave_editor()` - 28 edges

## Surprising Connections (you probably didn't know these)
- `sha256()` --indirect_call--> `stream()`  [INFERRED]
  tools/package-release.py → tests/test_release_security.py
- `main()` --calls--> `verify_manifest()`  [INFERRED]
  tools/package-release.py → source/pc/updates.py
- `run()` --calls--> `generate()`  [INFERRED]
  tests/desktop_self_test.py → source/pc/vault.py
- `run()` --calls--> `configure_app()`  [INFERRED]
  tests/desktop_self_test.py → source/pc/interface.py
- `run()` --calls--> `theme_module()`  [INFERRED]
  tests/desktop_self_test.py → source/pc/interface.py

## Import Cycles
- None detected.

## Communities (33 total, 4 thin omitted)

### Community 0 - "startApp"
Cohesion: 0.06
Nodes (89): startApp(), applyAppearance(), applyEntryColors(), ask(), brand(), bulkDialog(), categoryDialog(), changeList() (+81 more)

### Community 1 - "MainActivity"
Cohesion: 0.06
Nodes (5): AuthFailure, Bridge, MainActivity, WebChromeClient, WebViewClient

### Community 2 - "interface.py"
Cohesion: 0.06
Nodes (33): http_client_module(), run(), main(), errors_module(), __init__(), generator_module(), generate(), importer_module() (+25 more)

### Community 3 - "model_module"
Cohesion: 0.07
Nodes (34): model_module(), additional_fields(), bulk_edit(), category(), category_descendants(), category_path(), delete_category(), describe_changes() (+26 more)

### Community 4 - "crypto_module"
Cohesion: 0.11
Nodes (42): connection_status(), crypto_module(), b64(), canonical(), change_password(), checked_envelope(), create(), decode() (+34 more)

### Community 5 - "sync_ui_module"
Cohesion: 0.11
Nodes (35): config(), __init__(), __init__(), sync_ui_module(), auto_sync(), browse_archive(), browse_copies(), connected() (+27 more)

### Community 6 - "storage_module"
Cohesion: 0.12
Nodes (25): save_key(), protected_module(), _dpapi(), load(), save(), storage_module(), acquire(), change_password() (+17 more)

### Community 7 - "drive_module"
Cohesion: 0.15
Nodes (24): drive_module(), _call(), checkpoints(), delete(), delete_cloud(), fetch(), file_id(), folders() (+16 more)

### Community 8 - "web-worker-browser.mjs"
Cohesion: 0.08
Nodes (16): bootstrap, entry, request(), cleanup(), fail(), receive(), worker, call() (+8 more)

### Community 9 - "leave_editor"
Cohesion: 0.19
Nodes (24): add_category(), backups(), category_context_menu(), category_menu(), clear_editor(), color_category(), delete_entries(), delete_entry() (+16 more)

### Community 10 - "app_module"
Cohesion: 0.13
Nodes (21): app_module(), change_entry_sort(), changeEvent(), check_idle(), choose_close_action(), clear_clipboard(), closeEvent(), delete_local_save() (+13 more)

### Community 11 - "files"
Cohesion: 0.08
Nodes (23): files, PasswordManager-android.apk, PasswordManager-localweb.zip, PasswordManager-portable.zip, PasswordManager-third-party-sources.zip, PasswordManager-web.zip, PasswordsManager.exe, bytes (+15 more)

### Community 12 - "updates_module"
Cohesion: 0.16
Nodes (21): updates_module(), check(), finished(), download_release(), github_asset(), redirect_request(), __init__(), install_downloaded() (+13 more)

### Community 13 - "launcher.py"
Cohesion: 0.16
Nodes (10): choose_vault(), create_server(), dispatch(), do_GET(), do_POST(), reply(), main(), read_vault() (+2 more)

### Community 14 - "cloud_browser_module"
Cohesion: 0.16
Nodes (12): cloud_backups_module(), backup_time(), copy_times(), display_time(), group_copies(), ordered_copies(), select(), cloud_browser_module() (+4 more)

### Community 15 - "desktop_self_test.py"
Cohesion: 0.15
Nodes (3): synthetic_directory(), edit(), round_trip()

### Community 16 - "app.js"
Cohesion: 0.12
Nodes (16): additionalFieldsModule, bulkEntriesModule, categoriesModule, cloudBackupsModule, coreModule, driveModule, entryOrderModule, entryReviewModule (+8 more)

### Community 17 - "safe"
Cohesion: 0.19
Nodes (12): action_menu(), field(), button(), confirm_copy_restore(), confirm_recovery(), deletion_settings(), run(), generator_dialog() (+4 more)

### Community 18 - "build_editor"
Cohesion: 0.20
Nodes (14): build_editor(), check_entry_spaces(), copy_password(), edit_entry(), fill_editor(), open_or_create(), position_toast(), refresh_startup_badge() (+6 more)

### Community 19 - "category_list_module"
Cohesion: 0.17
Nodes (12): mousePressEvent(), category_list_module(), arrow_at(), dragMoveEvent(), drop_target(), dropEvent(), initStyleOption(), keyPressEvent() (+4 more)

### Community 20 - "build-android.py"
Cohesion: 0.25
Nodes (5): certificate(), _dpapi(), canonical(), dpapi(), main()

### Community 21 - "error"
Cohesion: 0.15
Nodes (12): configure_app(), remove(), error(), main(), save(), operation(), values(), icons_module() (+4 more)

### Community 22 - "subprocess"
Cohesion: 0.24
Nodes (4): run(), build(), main(), build()

### Community 23 - "package-release.py"
Cohesion: 0.31
Nodes (5): build(), bundle(), archive(), main(), sha256()

### Community 25 - "add_extra_field"
Cohesion: 0.25
Nodes (9): add_extra_field(), configure_entry_input(), activate(), guard(), copy_secret_value(), mark_dirty(), refresh_suggestions(), remove_extra_field() (+1 more)

### Community 26 - "apply_theme"
Cohesion: 0.32
Nodes (8): apply_theme(), ask_password(), merge_encrypted(), open_export(), recover(), security_settings(), toggle_theme(), warn_exports()

### Community 27 - "Защита и ограничения 2.0.0"
Cohesion: 0.40
Nodes (4): Защита и ограничения 2.0.0, Изменения, Перед стабильным выпуском, Что не гарантируется

### Community 28 - "change_entries"
Cohesion: 0.60
Nodes (5): categorize_entries(), change_entries(), color_entries(), entry_context_menu(), entry_menu()

### Community 29 - "Password Manager 2.0.0"
Cohesion: 0.50
Nodes (3): Password Manager 2.0.0, Исходники и сборка, Установка и переход с 0.43.2

## Knowledge Gaps
- **4 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `app_module()` connect `app_module` to `interface.py`, `model_module`, `crypto_module`, `sync_ui_module`, `storage_module`, `leave_editor`, `safe`, `build_editor`, `category_list_module`, `error`, `add_extra_field`, `apply_theme`, `change_entries`?**
  _High betweenness centrality (0.193) - this node is a cross-community bridge._
- **Are the 2 inferred relationships involving `app_module()` (e.g. with `configure_app()` and `main()`) actually correct?**
  _`app_module()` has 2 INFERRED edges - model-reasoned connections that need verification._
- **Should `startApp` be split into smaller, more focused modules?**
  _Cohesion score 0.06002239641657335 - nodes in this community are weakly interconnected._
- **Why does `errors_module()` connect `interface.py` to `model_module`, `crypto_module`, `sync_ui_module`, `storage_module`, `drive_module`, `app_module`, `updates_module`, `launcher.py`?**
  _High betweenness centrality (0.083) - this node is a cross-community bridge._
- **Are the 5 inferred relationships involving `startApp()` (e.g. with `checkAutoSync()` and `connectDrive()`) actually correct?**
  _`startApp()` has 5 INFERRED edges - model-reasoned connections that need verification._
- **Should `MainActivity` be split into smaller, more focused modules?**
  _Cohesion score 0.057692307692307696 - nodes in this community are weakly interconnected._
- **Are the 37 inferred relationships involving `model_module()` (e.g. with `additional_fields()` and `backup_diff()`) actually correct?**
  _`model_module()` has 37 INFERRED edges - model-reasoned connections that need verification._