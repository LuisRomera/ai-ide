# App nativa: medidas y paridad

La app actual (Tauri) no se retira hasta que esta lista esté completa.

## Fase 0: piloto (1 de enero de 2027)

Medido en Linux x64, en una pantalla oculta (Xvnc), con el mismo proyecto de 10 archivos de Python y pyright en las dos.
La app actual es la 0.1.0 y dibuja con el procesador, porque esa pantalla no da acceso a la gráfica a su motor web.
La memoria es la de la app con su servidor, sin los servidores de lenguaje.

| Medida | App actual | Nativa, con gráfica | Nativa, sin gráfica |
|---|---|---|---|
| Arranque hasta poder escribir | 1,66 s | 0,36 s | 0,31 s |
| Memoria con 10 archivos | 484 MB | 245 MB | 237 MB |
| Memoria con el de 200.000 líneas además | 871 MB | 479 MB | 487 MB |
| De la tecla a la pantalla (media / p95) | 23,8 / 26,8 ms | 16,5 / 24,1 ms | 21,8 / 29,6 ms |
| Lo mismo en 200.000 líneas | 25,0 / 30,1 ms | 17,1 / 23,1 ms | 21,1 / 27,3 ms |
| Abrir el de 200.000 líneas | 0,45 s | 0,12 s | 0,12 s |
| Rueda en él: imágenes por segundo / peor pausa | 51 / 35 ms | 56 / 35 ms | 57 / 34 ms |
| Procesador en 5 s de rueda | 5,5 s | 2,9 s | 23,9 s |

Sin comprobar todavía: macOS, Windows y ARM.

## Hecho en el piloto

- [x] Abrir un proyecto local o de otro equipo (dirección y token)
- [x] Árbol, pestañas, guardar
- [x] Editor: colores, avisos subrayados, autocompletar, ayuda, ir a la definición, renombrar en varios archivos
- [x] Puntos de interrupción (solo se marcan), comparar con git, acentos, ñ y emojis
- [x] Terminal
