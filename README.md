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

## Varios proyectos y ventanas

Las pestañas de arriba son los proyectos abiertos: + abre otro, Ctrl+Alt+Re Pág y Ctrl+Alt+Av Pág
cambian entre ellos, y se pueden arrastrar para ordenarlos. Los que no se ven siguen en marcha, con sus
terminales y su depuración. Clic derecho en la pestaña de un archivo, «Abrir en una ventana nueva»
(Mayús+F4), lo abre aparte; comparte los cambios y los puntos de interrupción con el proyecto. También
se puede pasar un proyecto entero a otra ventana. F11, o el botón junto a Ajustes, pone la ventana a
pantalla completa.

## Markdown

Los `.md` se abren con el código a un lado y la vista previa al otro. Los tres botones a la derecha de las
pestañas cambian entre código, ambos y vista previa, y se recuerda el último. Los dos lados se desplazan a
la vez, y los enlaces a otros archivos del proyecto se abren en el IDE.

## Ejecutar cualquier lenguaje

Mayús+F10 ejecuta el archivo actual. Hay más de 50 lenguajes predefinidos, y el compilador o
intérprete tiene que estar instalado en la máquina donde corre el IDE. También se detectan las tareas
de Cargo, npm, Maven, Gradle, Go, .NET, CMake, Make y otros.

- **Configuraciones:** «Editar configuraciones» ofrece 93 tipos de lenguajes, frameworks, pruebas y
  herramientas (Python, Java, Vite, Next.js, Angular, Spring Boot, Django, FastAPI, pytest, JUnit,
  Docker Compose…), primero los que detecta en el proyecto. Cada uno pide lo suyo (puerto, perfil,
  argumentos, módulo) y enseña el comando que resulta. También tienen variables de entorno
  (`CLAVE=valor;OTRA=valor`, o en una tabla con el botón de al lado; se puede pegar un `.env`), un comando
  previo y «Varias a la vez». Se guardan en `.ai-ide/run.json`.
- **Webs:** al ejecutar Vite, Next.js y demás, la página se abre en el navegador del IDE cuando el
  servidor está listo; con Depurar, además, conectada al depurador.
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
- **Alt+Intro**, o Ctrl+Intro (⌘+Intro en Mac), importa la clase o función que falta y ofrece los demás
  arreglos. También sale al dejar el ratón encima del nombre subrayado. En Python se elige entre `from x
  import y` e `import x`, arriba del archivo o solo en la función, y busca en el proyecto, en la
  biblioteca estándar y en los paquetes del entorno.
- **Importar en cualquier lenguaje**: si el servidor del lenguaje no ofrece el import, o no hay servidor, lo
  busca el propio IDE en el proyecto y en sus bibliotecas: Java, Kotlin, Scala, Groovy, C#, F#, PHP, Go, C, C++,
  JavaScript, TypeScript, Vue, Svelte, Ruby, Dart, Elixir, Haskell, Lua, Zig, Rust, Swift, Perl y Protobuf.
- **Dependencias nuevas**: al instalar una, o al cambiar `package.json`, `requirements.txt`, `pom.xml`,
  `build.gradle`, `Cargo.toml`, `go.mod`, `composer.json`…, se puede importar sin reiniciar nada. Si `package.json`,
  `requirements.txt` o `composer.json` piden algo que no está instalado, el IDE ofrece instalarlo.
- **Bibliotecas externas**, en el árbol del proyecto, muestra el código de Python y sus paquetes, el
  JDK, los `.jar` de Maven y Gradle, Cargo y Go. Son de solo lectura.

### Entornos de Python

El nombre del entorno sale en la barra de estado al abrir un archivo de Python. Haz clic ahí, o en
Archivo, «Entorno de Python…», para elegir otro (`.venv`, conda, poetry, pipenv, pyenv, uv o cualquier
ruta) o crear uno nuevo con lo que pida `requirements.txt` o `pyproject.toml`. Lo usan el
autocompletado, Ejecutar, Depurar y los terminales, que se abren ya dentro del entorno (se puede quitar
en ese mismo cuadro). En un repositorio con varios proyectos, cada carpeta puede tener el suyo. Se
guarda en `.ai-ide/project.json`.

## Depurar

Clic a la izquierda de una línea para poner un punto de interrupción (clic derecho: condición, número
de veces o mensaje) y Mayús+F9. F8 siguiente línea, F7 entrar, Mayús+F8 salir, F9 continuar, Alt+F9
hasta el cursor. Alt+F8 evalúa una expresión, y el panel Depurar tiene una consola para lo mismo.

Evaluar y la consola usan el lenguaje del código donde está parado, con sus colores y autocompletado.

Funciona con Python, Java, JavaScript y TypeScript (Node y navegador), C, C++, Rust y Go. En C, C++ y Rust usa gdb
14 o posterior si está, y si no CodeLLDB; en su consola, `-exec` delante envía una orden al depurador.
«Conectar el depurador» se une a un programa que ya está en marcha (Python, Node o Java).

### El front, dentro del IDE

Alt+F2 abre un navegador en una pestaña. Es un Chrome sin ventana que corre en la máquina del IDE, así
que `localhost` es esa máquina también cuando te conectas desde otro equipo. Usa el Chrome, Edge,
Chromium o Brave instalado, o el que se descarga desde Ajustes, Lenguajes (130 MB).

- El botón del bicho lo une al depurador: los puntos de interrupción del editor paran el código de la
  página, también TypeScript y archivos empaquetados con *source maps*. El front y el back se pueden
  depurar a la vez. Necesita Node.
- Tiene las herramientas de desarrollo de Chrome, tamaños de móvil, esquema claro u oscuro y capturas.
- Si no encuentra el código de la página, elige su carpeta en el menú del navegador.
- Límites: no hay selectores nativos de color y fecha, ni búsqueda dentro de la página. En algunos
  Linux Chrome no puede aislar las páginas; el IDE avisa, y conviene usarlo solo con sitios de confianza.

## Bases de datos y mensajería

Archivo, Conectar a una base de datos (o el icono del cilindro, a la izquierda). Funciona con PostgreSQL, MySQL,
MariaDB, SQLite, SQL Server, Oracle, DuckDB, H2, ClickHouse, Db2, Firebird, Snowflake y Trino, y con cualquier otra
que tenga conector JDBC, indicando sus coordenadas de Maven o su `.jar`. El conector se descarga de Maven Central la
primera vez, en `~/.local/share/ai-ide/drivers`. Necesita Java 17 o posterior; si no hay, se instala también.

El panel muestra esquemas, tablas y columnas. Doble clic en una tabla enseña sus datos, que se pueden filtrar, ordenar
y descargar como CSV. En una consola SQL, o en un archivo `.sql` del proyecto, Ctrl+Intro ejecuta la consulta del
cursor o la selección. Las conexiones se guardan en `databases.json`, en la carpeta de configuración; las contraseñas,
solo si se pide, sin cifrar y con permisos solo para el usuario.

Kafka, MongoDB, Redis, Elasticsearch (y OpenSearch) y JMS se conectan desde el mismo sitio. Doble clic en el árbol abre una
pestaña con el contenido:

- **Kafka**: brokers, temas, particiones y grupos de consumidores. Los mensajes se leen desde el principio, el final, un
  offset o una fecha, se filtran y se siguen en vivo, sin mover los offsets de ningún grupo. Se entienden texto, JSON,
  números, bytes y Avro con Schema Registry. También publica mensajes, crea, vacía y borra temas, cambia su
  configuración y muestra el retraso de cada grupo y mueve sus offsets.
- **MongoDB**: colecciones, índices y documentos, que se filtran y editan. La consola entiende lo más usado del lenguaje
  de `mongosh` (`find`, `aggregate`, `insert`, `update`, `delete`, índices…), no JavaScript.
- **Redis**: claves agrupadas por `:`, con sus valores, su caducidad y una consola. No sigue las redirecciones de un clúster.
- **Elasticsearch**: índices, búsquedas con la sintaxis de Lucene o en JSON, edición y una consola como la de Kibana.
- **JMS**: ActiveMQ, Artemis, IBM MQ, RabbitMQ y cualquier otro broker, indicando su conector. Ver una cola no saca sus
  mensajes. Solo ActiveMQ y Artemis dan la lista de colas; en los demás se añaden por su nombre.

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

- `crates/core`: archivos, búsqueda, terminales, ejecución, Git, historial local, bases de datos,
  librerías, herramientas, y qué servidor de lenguaje o depurador usa cada archivo. No sabe nada de HTTP.
- `crates/server`: HTTP, WebSocket, autenticación e interfaz embebida. Binario `ai-ide`.
- `crates/desktop`: ventana nativa con Tauri.
- `ui`: interfaz en TypeScript, con Monaco y xterm.js.
