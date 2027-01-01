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

### Cerrar la ventana con algo en marcha

- **En el navegador**, los programas, los terminales y los agentes siguen en el servidor, y vuelven a
  aparecer al abrir el proyecto. Se detienen al cerrar su pestaña o al parar el servidor. Una depuración
  termina con la página, y un archivo SQL a medio ejecutar se queda en las sentencias ya enviadas.
- **En la app de escritorio** el servidor va dentro: al cerrar la última ventana con algo en marcha,
  pregunta si dejarlo en segundo plano, donde sigue todo, o detenerlo. Para volver, abre la app otra vez.
  Salir desde el Dock del Mac o apagar el equipo lo detiene sin preguntar.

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

## SonarLint

Busca errores, código confuso y fallos de seguridad mientras escribes, en Python, JavaScript, TypeScript, Java, PHP, Go, HTML, CSS, XML, YAML, Docker, Terraform y otros; también C y C++ si hay un `compile_commands.json`. Se instala desde la barra de estado la primera vez (unos 110 MB de descarga; necesita Java 25 o posterior, que el IDE también instala) y después descarga los analizadores que le faltan: con varios lenguajes puede ocupar unos 700 MB en disco. Los avisos salen en el código y en el panel Problemas, en amarillo, o en amarillo anaranjado los más graves; el rojo es solo para errores. Con `Alt+Intro` se arreglan, se lee el porqué de la regla o se desactiva. Desde «SonarLint» en la barra de estado se eligen las reglas y se analizan los archivos con cambios de Git. No envía datos de uso. El motor es el de SonarSource, y sus textos están en inglés.

## Git en el editor

- Al final de la línea actual: quién la cambió, cuándo y en qué commit. Al pulsarlo se abre el commit.
- En el margen: lo añadido, cambiado o borrado desde el último commit. Al pulsar una marca se ve lo que había y se puede deshacer solo ese trozo (`Ctrl+Alt+Z`). `Ctrl+Alt+Mayús+↓` y `↑` van de un cambio a otro.
- En la barra de estado: commits por enviar (↑) y por traer (↓), y archivos con cambios (●).
- «Rollback…» devuelve archivos al último commit. Está en los menús de Git, en el panel Commit y con el botón derecho sobre archivos y carpetas con cambios. Se eligen en una lista, y lo que se quita queda en el historial local o en la papelera.
- Cada 15 minutos mira si hay algo nuevo en el repositorio remoto, y avisa. Nunca pide contraseñas. Se cambia o se apaga en Configuración → Editor → Git.
- El mensaje del commit lo escribe o lo completa la IA con el botón ✦ o `Ctrl+Espacio`: Claude Code, Antigravity, OpenCode o cualquier modelo por API. Sigue el idioma y el estilo de los commits anteriores. Se le envían los cambios elegidos, salvo el contenido de archivos que suelen tener secretos (`.env`, claves, certificados…).

## OpenAPI

Los documentos de OpenAPI (3.0, 3.1 y 3.2) y Swagger 2.0, en YAML o JSON, se comprueban y se completan mientras escribes, incluidas las referencias `$ref`, también a otros archivos. Al lado se ve la página de la API, desde la que se prueban las operaciones: parámetros, cuerpo, archivos, autorización y respuesta, o se copian como cURL. Las peticiones salen de la máquina donde se ejecuta el IDE. «Traer el OpenAPI de un servidor…» lo descarga de una aplicación en marcha, como las de FastAPI o Spring.

## Drools

Los archivos `.drl` (y `.dslr`, `.dsl`) se reconocen solos. Se colorean y se completan: atributos, condiciones, acciones, variables, tipos declarados, y los campos y métodos de las clases de Java o Kotlin del proyecto, cuyo `import` se añade solo. Ctrl/⌘+clic lleva a la clase, al campo, a la regla que se extiende o a donde se define una variable. Avisa si falta `end` o `then`, si un paréntesis no se cierra o si una regla está repetida. Las tablas `.gdst`, `.dmn` y `.bpmn` se abren como XML.

## Botones de los paneles

Hay una barra de botones a cada lado. Arrastra un botón para cambiarlo de orden o llevarlo a la otra barra:
su panel se abre en ese lado, o debajo del editor si el botón está en la parte de abajo. Con el botón derecho se
puede ocultar o mover sin arrastrar, y los tres puntos, que solo salen si hay alguno oculto, sirven para recuperarlos. Un panel con el
botón oculto se sigue abriendo con su atajo o desde Ver, Paneles; ahí también se ocultan las barras enteras.

## Mover y copiar archivos

En el árbol del proyecto, arrastra archivos o carpetas para moverlos (el aviso permite deshacerlo), o con Ctrl
(⌥ en Mac) para copiarlos. También se pueden cortar, copiar y pegar con Ctrl/⌘+X, C y V o con el botón derecho,
incluso entre proyectos. Ctrl/⌘+clic y Mayús+clic eligen varios. Si se arrastran a un editor, se abren en él.

Para traer archivos de tu ordenador al proyecto, arrástralos al árbol, pégalos, o usa «Subir archivos…» del
menú. Nada se reemplaza sin preguntar, y lo reemplazado va a la papelera.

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
- «Configurar con IA» mira el proyecto y propone cómo se arranca: programas, `.venv`, variables y los pasos de
  la primera vez. «Completar con IA» rellena lo que falta de una. No se guarda ni se ejecuta nada sin que lo
  apruebes. De los archivos con secretos, como `.env`, solo se envía el nombre.
- **Webs:** al ejecutar Vite, Next.js y demás, la página se abre en el navegador del IDE cuando el
  servidor está listo; con Depurar, además, conectada al depurador.
- **Lenguajes nuevos o cambiados:** Ajustes, Ejecución, o `languages.json` en la carpeta de configuración
  (`~/.config/ai-ide`, `~/Library/Application Support/ai-ide` o `%APPDATA%\ai-ide`):

  ```json
  [{ "name": "Mi lenguaje", "ext": ["mio"], "run": "mio-compilador {file} -o {out} && {out}" }]
  ```

## Agentes

El icono de las estrellas (Alt+A) abre un panel a la derecha para trabajar con **Claude Code**, **Antigravity**,
**OpenCode**, cualquier otro agente que hable el Agent Client Protocol (ACP), o **cualquier modelo con su API**. Son los
mismos programas que se usan en el terminal, con tu cuenta, tus ajustes y tus conversaciones. El que falte se instala
desde el propio panel, y también se entra en la cuenta desde ahí.

- **Pedir**: Intro envía, Mayús+Intro cambia de línea y Esc para. `@` nombra un archivo, `/` enseña las órdenes del agente y
  se pueden pegar imágenes. Ctrl+Alt+A pregunta por lo seleccionado en el editor. Lo que se envía mientras trabaja espera
  su turno.
- **Cuánto se le deja hacer**, en cada conversación: preguntar cada cambio y cada comando, aceptar los cambios y preguntar
  los comandos, solo planificar, o todo sin preguntas. Mayús+Tab pasa de uno a otro. Las preguntas enseñan las líneas que
  cambian, y se puede contestar que no y decir qué hacer en su lugar.
- **Todo el IDE a su alcance**: pueden usar tus conexiones a bases de datos, Kafka, Redis, MongoDB, Elasticsearch y JMS, tus
  clústeres de Kubernetes, Docker, Azure, AWS y Google Cloud, los terminales, el navegador y la propia ventana (lo que
  tienes abierto y seleccionado, los problemas, las configuraciones de ejecución). Pide, por ejemplo, «mira por qué falla
  el pod de pagos y qué dice su tabla». Vale para Claude Code, Antigravity, OpenCode y los modelos por API.
  - Mirar no se pregunta. Los cambios se preguntan, y «Siempre» vale para esa conexión en esa conversación. Borrar y leer
    contraseñas o secretos se pregunta cada vez. En el modo sin preguntas no se pregunta nada, y planificando no se cambia
    nada. Lo que está marcado como de solo lectura en su panel tampoco se cambia.
  - Las contraseñas de las conexiones no se dan al modelo, pero **lo que devuelven las consultas y las órdenes sí se envía al
    proveedor del modelo**, como el código. Tenlo en cuenta con datos personales o de producción.
  - El agente usa su propia conexión a la base de datos, aparte de la tuya. Si la contraseña no está guardada, abre tú antes
    la conexión.
- **Cambios**: la lista de los archivos que ha tocado la conversación, para compararlos en el editor y aceptarlos o
  deshacerlos, todos o uno a uno. Lo que cambie un comando no siempre aparece ahí: para eso está Git.
- **Conversaciones** del proyecto: buscar, seguir, seguir en una copia, cambiar el nombre, borrar y abrir en el terminal.
  Pueden trabajar varias a la vez; el IDE avisa cuando una pregunta algo o termina.
- **Modelo, esfuerzo y uso**: se cambian bajo el mensaje. El círculo enseña cuánto contexto está ocupado, en qué, los
  tokens, el coste y los límites de la cuenta, y permite resumir la conversación para dejar sitio. Cada agente enseña lo
  que sabe de todo esto: Antigravity y OpenCode dicen menos que Claude Code.
- **Instrucciones**: `CLAUDE.md` y `AGENTS.md` se abren o se crean al pie de la lista. Si solo hay uno de los dos, el IDE se
  lo da también a los agentes que no lo leen.
- **Modelos por API**: Claude, OpenAI, Gemini, OpenRouter, Mistral, DeepSeek, Grok, Groq, Together, Ollama, LM Studio o
  cualquier dirección compatible con OpenAI o con Claude. El propio IDE les da herramientas para leer, buscar, editar y
  ejecutar. Las claves se guardan en `agents.json`, en la carpeta de configuración, que solo puede leer tu usuario, y no se
  mandan al navegador; también se puede escribir `$NOMBRE` para usar una variable de entorno.

Antigravity usa aquí unos ajustes propios, copia de los tuyos, para que pregunte aunque en el terminal lo tengas en
automático. En el modo sin preguntas un agente puede ejecutar cualquier comando en la máquina donde corre el IDE.

## Autocompletado, navegación y código de las librerías

Vienen de servidores de lenguaje (LSP). Se instalan desde Ajustes, Lenguajes, o con
`ai-ide install <herramienta>` (`ai-ide tools` las lista), en `~/.local/share/ai-ide/tools` y sin
permisos de administrador: Python, Java, JavaScript y TypeScript, C y C++, Rust y Go. Para otros
lenguajes, la barra de estado indica qué instalar.

- **Ctrl+clic** (⌘+clic en Mac) o Ctrl+B va a la definición, también dentro de las librerías. Sobre la propia
  definición, lleva a donde se llama a la función o se crea la clase; si es en varios sitios, enseña la lista para elegir.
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
en ese mismo cuadro). En un repositorio con varios proyectos, cada carpeta puede tener el suyo; si solo
una lo tiene, lo usa también el resto. Se guarda en `.ai-ide/project.json`.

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

## Kubernetes

El icono del timón, a la izquierda (Alt+4). Salen los clústeres del kubeconfig de la máquina donde corre el IDE, minikube
incluido, y con «+» se añaden otros:

- **Azure (AKS), AWS (EKS) y Google (GKE)**: el IDE busca los clústeres de tu cuenta y configura el acceso. Hace falta
  `az`, `aws` o `gcloud` en esa máquina; si la sesión ha caducado, ofrece iniciarla en un terminal con una dirección y un código.
- **Cualquier otro** (OpenShift, Rancher, k3s…): pegando su kubeconfig o indicando el archivo.

Usa `kubectl`, y `kubelogin` en los AKS con cuentas de Microsoft Entra. Si faltan, el IDE los descarga.

- **Listas en directo** de pods, deployments, services, ingresses, configmaps, secrets, volúmenes, nodos, eventos y los
  demás tipos del clúster, también los que añaden los operadores, con filtro, orden, y uso de CPU y memoria si hay metrics-server.
- **De cada cosa**: descripción (`describe`), YAML, eventos, y según lo que sea, logs, pods, datos o versiones anteriores.
- **Logs** de un pod, o de todos los de un deployment, según se escriben: con filtro, hora, pausa y la ejecución anterior.
- **Cambiar**: escalar, reiniciar, volver a una versión anterior, editar el YAML (enseña las diferencias antes de aplicar, y
  avisa si alguien lo ha cambiado mientras), crear desde YAML, crear y borrar namespaces, editar configmaps y secrets,
  lanzar o pausar un cronjob, y vaciar nodos.
- **Terminal dentro de un pod**, en su pestaña «Terminal» o con el botón de la lista: también desde un deployment, eligiendo
  contenedor, y se puede pasar al panel de abajo. Y `port-forward`, para abrir un servicio en el navegador del IDE.
- Con un `.yaml` de Kubernetes abierto, «Aplicar este YAML en Kubernetes…» (Ctrl+Mayús+A) lo comprueba y lo aplica.

Los valores de los secrets están ocultos hasta que se piden. Con el botón derecho, un clúster se puede dejar en **solo
lectura**: el IDE rechaza entonces cualquier cambio desde el panel. En los que no son locales, los cambios se confirman.

## Docker

El icono de la ballena (Alt+7). Usa el Docker de la máquina donde corre el IDE, y con «+» el de otras, por SSH o por TCP
con certificados.

- **Listas en directo** de contenedores (con su CPU y memoria), proyectos de Compose, imágenes, volúmenes y redes.
- **De un contenedor**: logs según se escriben, terminal dentro, procesos, puertos (que se abren en el navegador del IDE),
  volúmenes y variables, con las que parecen un secreto ocultas.
- **Hacer**: crear, arrancar, parar, pausar, reiniciar, cambiar el nombre, arrancar solo y borrar contenedores; bajar, subir,
  etiquetar y borrar imágenes, y ver sus capas; crear y borrar volúmenes y redes; y liberar espacio, viendo antes cuánto.
- **Compose**: levantar, construir, parar y quitar un proyecto, y ver juntos los logs de todos sus contenedores.
- Con el botón derecho en un `compose.yaml` o en un `Dockerfile`, levantarlo o construir la imagen.

## Azure, AWS y Google Cloud

El icono de la nube (Alt+8). Cada nube se usa con su propio programa, `az`, `aws` o `gcloud`. Si falta, el IDE lo
descarga. La sesión se inicia en un terminal, con una dirección y un código, y la guarda ese programa: el IDE no ve la
contraseña ni las claves.

- **Cuentas**: las suscripciones de Azure, los perfiles de AWS con su región y los proyectos de Google Cloud. Se puede elegir
  la de siempre y dejar cualquiera en **solo lectura**.
- **De la cuenta**: gasto del mes, presupuestos, permisos, límites, actividad, y en Azure también directivas, bloqueos y
  servicios activados.
- **Servicios**: máquinas, funciones, contenedores, Kubernetes, almacenamiento, bases de datos, redes, DNS, colas, secretos,
  alarmas, logs, IA… Unos 50 o 70 de cada nube, con sus acciones. Lo escrito en «Buscar un servicio» los encuentra.
- **Un clúster** de AKS, EKS o GKE se abre en el panel de Kubernetes.
- **Cualquier otra orden** ejecuta lo que no esté en el panel, con la cuenta elegida.

Antes de cambiar algo se enseña la orden que se va a ejecutar, y para borrar hay que escribir el nombre. Los secretos no se
ven hasta que se piden y nunca van en la línea de órdenes, que otros usuarios de la máquina podrían leer. Las listas se
releen cada minuto y después de cada cambio, salvo la del gasto: AWS cobra 0,01 dólares por cada consulta.

Las tablas de servicios están en `crates/core/src/cloud/*.txt`; para añadir uno basta con escribir sus líneas.

## Bases de datos y mensajería

Archivo, Conectar a una base de datos (o el icono del cilindro, a la izquierda). Funciona con PostgreSQL, MySQL,
MariaDB, SQLite, SQL Server, Oracle, DuckDB, H2, ClickHouse, Db2, Firebird, Snowflake y Trino, y con cualquier otra
que tenga conector JDBC, indicando sus coordenadas de Maven o su `.jar`. El conector se descarga de Maven Central la
primera vez, en `~/.local/share/ai-ide/drivers`. Necesita Java 17 o posterior; si no hay, se instala también.

El panel muestra esquemas, tablas y columnas. Doble clic en una tabla enseña sus datos, que se pueden filtrar, ordenar
y descargar como CSV. En una consola SQL, o en un archivo `.sql` del proyecto, Ctrl+Intro ejecuta la consulta del
cursor o la selección. Un archivo `.sql` también se ejecuta entero: con ▶, con «Ejecutar todo» en su barra o con el botón
derecho en el árbol. Antes se elige la base de datos, o se configura una nueva, y se avisa de lo que borra. Se entienden
`GO` de SQL Server y `DELIMITER` de MySQL, pero no las órdenes de `psql`. Las conexiones se guardan en `databases.json`, en la carpeta de configuración; las contraseñas,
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

Siguen los de IntelliJ. Ctrl+Mayús+A busca cualquier acción por su nombre. En Ajustes, Atajos, se
cambian todos, también los del editor, las listas, el árbol y el navegador: cada acción admite varios,
vale pulsar dos veces Mayús, Ctrl o Alt, y se avisa si la tecla ya la usa otra. El navegador se reserva
algunos (Ctrl+W, Ctrl+T, Ctrl+N); en la app de escritorio funcionan. En un terminal, Ctrl o Alt con una
letra son del terminal.

Para comentar: Ctrl+/ la línea o las líneas elegidas, Ctrl+Alt+/ el párrafo entero y Ctrl+Mayús+/ la
selección como bloque. Con teclado español, donde la barra está en Mayús+7, vale Ctrl+Mayús+7 y Ctrl+Alt+7.

## Temas

En Ajustes, Apariencia, se elige el tema, o uno para cuando el sistema está oscuro y otro para cuando
está claro. Oscuros: Oscuro, Dracula, Catppuccin Mocha, Tokyo Night, One Dark Pro, Nord, Gruvbox, Rosé
Pine, Rojo sangre y Brasas. Claros: Claro, GitHub Light y Solarized Light.

En Ver, Temas de color, está el editor: cambia todos los colores de la interfaz, el código, Git y el
terminal, o saca un tema entero de unos pocos colores. Un tema se exporta a un archivo, y se importan
los exportados y los de VS Code.

## Idiomas

La interfaz está en español, inglés, francés, alemán y portugués. Usa el del navegador, y se cambia en
Ajustes, Apariencia.

Idioma, temas y atajos se guardan en cada navegador.

El código se escribe en español. Al compilar, `ui/i18n/plugin.ts` busca cada texto en los catálogos
`ui/i18n/*.json`; uno que falte se queda en español. Para añadir un idioma, crea su catálogo y ponlo en
`plugin.ts`, `ui/src/i18n.ts` y `ui/src/boot.ts`.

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
