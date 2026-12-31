# AI IDE

IDE rápido para cualquier lenguaje, con el núcleo en Rust. Funciona como aplicación de
escritorio y como servidor al que se accede desde el navegador.

## Usarlo

```sh
ai-ide serve          # solo desde esta máquina
ai-ide serve --lan    # también desde otros equipos de la red
ai-ide url            # muestra la dirección de acceso, con el token
```

La app de escritorio (`ai-ide-desktop`) arranca el mismo servidor y abre una ventana. Mientras
está abierta también se puede entrar desde el navegador; la dirección y el permiso para otros
equipos están en Ajustes. `ai-ide-desktop serve` funciona igual que `ai-ide serve`.

**Seguridad.** Quien tenga el token puede ejecutar programas como tu usuario, y el tráfico va por
HTTP sin cifrar. Úsalo en redes de confianza o detrás de una VPN o un proxy con HTTPS. Para cambiar
el token, borra el archivo `token` de la carpeta de configuración y reinicia.

## Ejecutar cualquier lenguaje

Mayús+F10 ejecuta el archivo actual. Hay más de 50 lenguajes predefinidos, y el compilador o
intérprete tiene que estar instalado en la máquina donde corre el IDE. También se detectan las tareas
de Cargo, npm, Maven, Gradle, Go, .NET, CMake, Make y otros.

- **Comandos del proyecto:** «Editar configuraciones», guardados en `.ai-ide/run.json`.
- **Lenguajes nuevos o cambiados:** Ajustes, Ejecución, o `languages.json` en la carpeta de configuración
  (`~/.config/ai-ide`, `~/Library/Application Support/ai-ide` o `%APPDATA%\ai-ide`):

  ```json
  [{ "name": "Mi lenguaje", "ext": ["mio"], "run": "mio-compilador {file} -o {out} && {out}" }]
  ```

## Autocompletado, navegación y código de las librerías

Vienen de servidores de lenguaje (LSP). Se instalan desde Ajustes, Lenguajes, o con
`ai-ide install <herramienta>` (`ai-ide tools` las lista), en `~/.local/share/ai-ide/tools` y sin
permisos de administrador: Python, Java, JavaScript y TypeScript, C y C++, Rust y Go. Para otros
lenguajes, la barra de estado indica qué instalar.

- **Ctrl+clic** o Ctrl+B va a la definición, también dentro de las librerías. Sobre la propia
  definición, lleva a donde se usa.
- **Alt+F7** lista los usos; **Ctrl+Alt+H**, quién llama a una función; **Ctrl+H**, quién hereda.
- **Bibliotecas externas**, en el árbol del proyecto, muestra el código de Python y sus paquetes, el
  JDK, los `.jar` de Maven y Gradle, Cargo y Go. Son de solo lectura.
- En un repositorio con varios proyectos de Python, cada uno usa su propio entorno virtual.

## Depurar

Clic a la izquierda de una línea para poner un punto de interrupción (clic derecho: condición, número
de veces o mensaje) y Mayús+F9. F8 siguiente línea, F7 entrar, Mayús+F8 salir, F9 continuar, Alt+F9
hasta el cursor. Alt+F8 evalúa una expresión, y el panel Depurar tiene una consola para lo mismo.

Funciona con Python, Java, JavaScript y TypeScript (Node), C, C++, Rust y Go. En C, C++ y Rust usa gdb
14 o posterior si está, y si no CodeLLDB; en su consola, `-exec` delante envía una orden al depurador.
«Conectar el depurador» se une a un programa que ya está en marcha (Python, Node o Java).

## Atajos

Siguen los de IntelliJ y se pueden cambiar en Ajustes, Atajos. Ayuda, Atajos de teclado los lista
todos, y Ctrl+Mayús+A busca cualquier acción. El navegador se reserva algunos (Ctrl+W, Ctrl+T, Ctrl+N);
en la app de escritorio funcionan.

## Instalar en Mac (Apple Silicon)

Descarga el `.dmg` de la [última versión](https://github.com/LuisRomera/ai-ide/releases/latest) y arrastra
AI IDE a Aplicaciones. La app no está notarizada por Apple, así que macOS la bloquea la primera vez.
Para permitirla:

```sh
xattr -dr com.apple.quarantine "/Applications/AI IDE.app"
```

Al subir una etiqueta `vX.Y.Z`, `.github/workflows/release.yml` compila el `.dmg` y publica la versión.

## Compilar

Requiere Rust y Node 20 o posterior.

```sh
cd ui && npm ci && npm run build && cd ..
cargo build --release                                       # target/release/ai-ide
cd crates/desktop && npx @tauri-apps/cli@2 build            # app de escritorio e instaladores
```

En Linux, la app de escritorio necesita además `libwebkit2gtk-4.1-dev`. Cada sistema genera sus
propios instaladores; `.github/workflows/build.yml` cubre Linux, macOS y Windows en x86 y ARM.

Para desarrollar la interfaz: `ai-ide serve`, abre su dirección para iniciar sesión, y `npm run dev` en `ui`.

## Estructura

- `crates/core`: archivos, búsqueda, terminales, ejecución, Git, historial local,
  librerías, herramientas, y qué servidor de lenguaje o depurador usa cada archivo. No sabe nada de HTTP.
- `crates/server`: HTTP, WebSocket, autenticación e interfaz embebida. Binario `ai-ide`.
- `crates/desktop`: ventana nativa con Tauri.
- `ui`: interfaz en TypeScript, con Monaco y xterm.js.
