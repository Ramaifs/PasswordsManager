<div align="center">

<h1>🔐 Password Manager 2.0.0</h1>

<p>
  <strong>Личное зашифрованное хранилище паролей для Windows, Android, браузера и локальной веб-версии</strong>
</p>

<p>
  <a href="https://github.com/Ramaifs/PasswordsManager/releases">
    <img src="https://img.shields.io/badge/Version-2.0.0-8B5CF6?style=for-the-badge&logo=github" alt="Version 2.0.0" />
  </a>
  <img src="https://img.shields.io/badge/Format-PMVAULT%20v1-51C796?style=for-the-badge" alt="PMVAULT v1" />
  <img src="https://img.shields.io/badge/Crypto-Argon2id%20%2B%20AES--256--GCM-0078D6?style=for-the-badge" alt="Argon2id + AES-256-GCM" />
  <img src="https://img.shields.io/badge/Python-3.12%20%2B%20PySide6-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python 3.12 + PySide6" />
</p>

<p>
  <a href="#-возможности">Возможности</a> •
  <a href="#-скриншоты">Скриншоты</a> •
  <a href="#-безопасность">Безопасность</a> •
  <a href="#-установка-и-переход-с-0432">Установка</a> •
  <a href="#-сборка-из-исходников">Сборка</a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/desktop-light.png" />
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/desktop-dark.png" />
  <img src="docs/screenshots/desktop-dark.png" alt="Интерфейс Password Manager 2.0.0" width="94%" />
</picture>

<p><em>Главное окно автоматически переключается под светлую и тёмную тему GitHub.</em></p>

</div>

---

## ✨ Возможности

Все версии приложения - **Windows**, **Android**, **сайт** и **локальная веб-версия** - работают с единым зашифрованным форматом `PMVAULT v1`.\
Мастер-пароль и ключ восстановления никогда не отправляются в Google Drive: синхронизируются только зашифрованные файлы хранилища.

- 🔒 **Надёжное шифрование** - `Argon2id` (64 MiB, 3 прохода, 4 потока) + `AES-256-GCM` для всего содержимого записей и дополнительных полей.
- 🔑 **Ключ восстановления и резервные копии** - восстановление доступа при забытом мастер-пароле, локальная история поколений и зашифрованный экспорт `.pmvault`.
- 🗂️ **Вложенные категории и быстрый поиск** - перетаскивание, сворачивание, цветные метки, автодополнение контактов из текущего хранилища и поиск по телефону независимо от форматирования (`+7999`).
- 📝 **Гибкие карточки записей** - сайт, логин, почта, телефон, основной и дополнительные скрытые пароли, заметка, а также отдельный компактный раздел **«Прочие пароли»** (например, код от домофона или Wi-Fi).
- 🎲 **Генератор паролей** - длина 8-128 символов, гибкий выбор наборов символов и исключение похожих знаков.
- ☁️ **Синхронизация через Google Drive** - добровольное подключение вашего собственного облака без промежуточных серверов приложения.
- 🎨 **Темы оформления и удобство** - светлая, тёмная и системная темы, настройка акцентного цвета, компактный режим окна и мгновенная блокировка хранилища.
- 🛡️ **Подписанные обновления Ed25519** - встроенный обновлятор Windows проверяет цифровую подпись манифеста, размер, `SHA-256` и запрещает откат версии.

---

## 📸 Скриншоты

<div align="center">
  <table>
    <tr>
      <td align="center" width="50%">
        <img src="docs/screenshots/desktop-dark.png" alt="Тёмная тема Password Manager" width="100%" /><br />
        <sub><strong>🌌 Тёмная тема</strong> - основной режим работы с записью, дополнительными скрытыми паролями и категориями.</sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/screenshots/desktop-light.png" alt="Светлая тема Password Manager" width="100%" /><br />
        <sub><strong>☀️ Светлая тема</strong> - чистый дневной интерфейс с мягкими акцентами.</sub>
      </td>
    </tr>
    <tr>
      <td align="center" width="50%">
        <img src="docs/screenshots/desktop-locked.png" alt="Экран блокировки хранилища" width="100%" /><br />
        <sub><strong>🔒 Экран блокировки</strong> - вход по мастер-паролю, восстановление по ключу, проверка копии и просмотр бэкапов Google Drive.</sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/screenshots/desktop-other-passwords.png" alt="Раздел Прочие пароли" width="100%" /><br />
        <sub><strong>✳️ Прочие пароли</strong> - упрощённый режим из двух полей (пароль и заметка) со вставкой из буфера обмена.</sub>
      </td>
    </tr>
  </table>
</div>

<details>
<summary>📱 Компактный размер окна (нажмите, чтобы раскрыть)</summary>

<br />

<div align="center">
  <img src="docs/screenshots/desktop-compact.png" alt="Компактное окно Password Manager" width="82%" />
</div>

</details>

---

## 🛡️ Безопасность

- **Формат контейнера:** `PMVAULT v1` (аутентифицированное шифрование `AES-256-GCM` с проверкой заголовка).
- **Формирование ключа:** `Argon2id` (`memory_cost = 65536 KiB`, `time_cost = 3`, `parallelism = 4`, `hash_len = 32`).
- **Обновления Windows:** манифест подписывается **Ed25519**; публичный ключ закреплён в `source/pc/updates.py`.
- **Мастер-пароль:** от 8 до 128 символов, при этом сохранена полная совместимость с прежними длинными фразами `0.43.2`.
- **Локальная изоляция:** без подключения Google Drive приложение полностью работает офлайн.

Подробные гарантии и ограничения безопасности описаны в [SECURITY.md](SECURITY.md).\
Уведомления и лицензии сторонних библиотек приведены в [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) и папке `licenses/`.

---

## 📦 Установка и переход с 0.43.2

| Платформа | Файл | Описание и перенос данных |
| --- | --- | --- |
| **Windows (установщик)** | `PasswordsManager.exe` | При первом запуске v2 безопасно копирует профиль из `%LOCALAPPDATA%\PersonalPasswordManager` в `%LOCALAPPDATA%\PersonalPasswordManagerV2` с проверкой `SHA-256`, сохраняя старые данные. |
| **Windows (Portable)** | `PasswordManager-portable.zip` | Распакуйте весь архив и запустите `PasswordManager.exe`. Данные хранятся в папке `data` рядом с приложением. |
| **Android** | `PasswordManager-android.apk` | Устанавливается поверх `0.43.2` (`com.ramaifs.passwordmanager`, `versionCode 52`, тот же сертификат подписи). Перед обновлением сохраните экспорт `.pmvault`. |
| **Локальная веб-версия** | `PasswordManager-localweb.zip` | Держите `WebMainLocal.exe` и `WebMainLocal.html` рядом и запускайте EXE. Выбранный файл `.pmvault` сохраняется напрямую на диске. |
| **Сайт (Web)** | `PasswordManager-web.zip` | Содержит `WebMain.html` для размещения по HTTPS с вашей конфигурацией Google OAuth. |

> [!WARNING]
> Для отката Windows исходный профиль v1 остаётся на месте.\
> Изменения, внесённые после перехода в v2, не переносятся обратно автоматически: сначала сохраните зашифрованный экспорт актуального состояния.\
> Не редактируйте одно облачное хранилище одновременно из двух разных версий.

<details>
<summary>🔐 Контрольные суммы (SHA-256) сборки 2.0.0</summary>

```text
226123ca9bc92f2b21b4adc82a9be709a2909b29ee02fa6bc12a34c1827e3ae6  PasswordsManager.exe
25e239cb82fcfa9bbe78d3bc6c86cbd22aba24e9dd1378a2faa90a280ce25e79  PasswordManager-portable.zip
bed4e6b6d24c12d2dbafa41add33858b79a176044715961de90e8f0953d7b8dd  PasswordManager-android.apk
9c5ddbc23995394e0cda4fcaf1bbbf2e7e626e3103b2eb45600892bd8d4e3e1f  PasswordManager-localweb.zip
4bbbf7da514a65b87165d29c8043d4956f0f72af58e336a2a363ed8c22deea0a  PasswordManager-web.zip
bfe9756f77ef381b7944b630a35a474e0e0ab47e408d62c19782caec38fe5d81  PasswordManager-third-party-sources.zip
```

</details>

---

## 🛠️ Сборка из исходников

В `source/pc/` находятся ровно пять модулей:
- `Main.py` - запуск приложения, версия и режим самопроверки `--self-test`.
- `interface.py` - окна, виджеты, темы и интерфейс Qt (PySide6).
- `vault.py` - модель данных, шифрование `PMVAULT v1`, генератор и хранение.
- `cloud.py` - синхронизация зашифрованных копий с Google Drive.
- `updates.py` - проверка обновлений GitHub и валидация подписи Ed25519.

### Windows (Python 3.12 x64)

Перед самостоятельной сборкой поместите конфигурацию Google OAuth типа Desktop app в `source/pc/google-desktop.json` (шаблон находится в `source/pc/google-desktop.example.json`; рабочий файл исключён из Git).\
Web OAuth client secret в клиентские файлы добавлять не нужно.

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements-lock.txt

# Сборка настольного приложения и установщика
.venv\Scripts\python tools/build-desktop.py
.venv\Scripts\python tools/build-desktop-installer.py --makensis "C:/Program Files (x86)/NSIS/makensis.exe"

# Сборка локальной и браузерной веб-версий
.venv\Scripts\python tools/build-localweb.py
.venv\Scripts\python tools/build-web.py
.venv\Scripts\python tools/build-web.py --local
```

### Android и самопроверки

```powershell
# Сборка Android APK (использует существующий ключ, совпадающий с 0.43.2)
python tools/build-android.py --sdk <Android-SDK> --jdk <JDK> --signing-dir <каталог-ключа>

# Автоматические проверки безопасности и интерфейса
python tests/test_release_security.py
python tests/test_localweb_shared_modules.py
python source/pc/Main.py --self-test build/source-check
```

<details>
<summary>📁 Структура проекта</summary>

```text
PasswordsManager/
├── source/
│   ├── pc/              # Windows-приложение (Python + PySide6)
│   ├── android/         # Android-клиент (com.ramaifs.passwordmanager)
│   ├── web/             # Веб-версия (HTML / JS / CSS + hash-wasm)
│   └── weblocal/        # Локальный HTTP-посредник для работы с .pmvault
├── docs/screenshots/    # Скриншоты интерфейса
├── tests/               # Самопроверки, тесты безопасности и совместимости
├── tools/               # Сценарии сборки, подписи и упаковки релизов
├── release/             # Подписанный manifest.json и SHA256SUMS.txt
├── licenses/            # Полные тексты лицензий сторонних компонентов
├── SECURITY.md          # Модель угроз и ограничения безопасности
└── THIRD_PARTY_NOTICES.md
```

</details>

---

## 📄 Лицензия

Собственный код распространяется на условиях [LICENSE.txt](LICENSE.txt).\
Сторонние компоненты (CPython, PySide6/Qt, cryptography, argon2-cffi, PyInstaller, hash-wasm) сохраняют свои оригинальные лицензии - см. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
