# Сторонние компоненты Password Manager 2.0.0

Собственный код распространяется по LICENSE.txt. Права сторонних библиотек сохраняются.

| Компонент | Версия проверенной Windows-сборки | Лицензия |
| --- | --- | --- |
| CPython | 3.12.10 | PSF |
| PySide6 / Shiboken6 / Qt | 6.12.0 | LGPLv3 и включённые уведомления |
| cryptography | 50.0.2 | Apache-2.0 / BSD |
| argon2-cffi | 25.1.0 | MIT |
| argon2-cffi-bindings | 26.1.0 | MIT; условия включённых частей Argon2 |
| cffi | 2.1.1 | MIT; условия libffi |
| PyInstaller | 6.22.3 | GPLv2 с исключением для собранных приложений |
| hash-wasm | по заголовку source/web/app.js | MIT, source/web/vendor/hash-wasm.LICENSE |

Полные уведомления находятся в licenses/. Исходные архивы Qt Base, Qt Translations и PySide Setup 6.12.0 предоставляются отдельным архивом PasswordManager-third-party-sources.zip с SHA-256 в манифесте релиза. Библиотеки не изменялись.

Для замены совместимых Qt DLL используйте portable-сборку с отдельным каталогом _internal. Собственный код и сценарии сборки находятся в репозитории. Обратная разработка, необходимая для отладки изменений LGPL-библиотек, разрешена в соответствии с LICENSE.txt. Подпись манифеста проверяет скачанный установщик и не запрещает локальную замену Qt DLL в portable-сборке.

Условия: https://www.qt.io/development/open-source-lgpl-obligations и https://pyinstaller.org/en/stable/license.html. Состав и версии необходимо повторно сверять при изменении зависимостей.
