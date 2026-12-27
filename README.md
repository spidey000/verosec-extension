# Captura de pantalla · Verosec

## Cargar la extensión en Chrome 120 o posterior

1. Descarga el ZIP de la versión más reciente desde [Releases](https://github.com/spidey000/verosec-extension/releases) y descomprímelo.
2. Abre `chrome://extensions` y activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y selecciona la carpeta que contiene `manifest.json`.
4. Recarga Verint y pulsa el icono de diafragma para abrir el panel. La extensión muestra una app sencilla de captura de pantalla con **Capturar pantalla**, que guarda la pestaña activa como PNG.
5. Abre **Ajustes**, escribe el código en el campo sin etiqueta y pulsa **Aceptar**. Si es correcto, se abre la aplicación de Verosec. Si cierras el panel, tendrás que volver a introducirlo.

El PIN de distribución es `4234`, el mismo en Dev y Producción. Es un bloqueo local del panel, no sustituye la autenticación del servidor.

Para preparar un release, ejecuta `node scripts/package-release.mjs /ruta/al/directorio-de-salida` desde el repositorio. El empaquetador verifica que el hash corresponda al PIN de distribución antes de crear el ZIP. El ZIP no incluye herramientas de preparación ni el PIN en claro.

## Enviar el audio de una llamada

1. Abre la llamada en **Verint** y espera a que cargue el reproductor.
2. Pulsa el icono de la extensión y comprueba que el panel muestra la llamada correcta.
3. Abre **Ajustes** desde el engranaje de la cabecera. En **Entorno de VeroSec**, elige **Dev** (predeterminado) o **Producción** y pulsa **Guardar ajustes** al pie de la ventana. Los envíos ya preparados conservan su destino.
4. Revisa **Llamada seleccionada**. Si corresponde, marca **Llamada previa** y pulsa **Extraer y encolar llamada**.
5. La extensión descarga y une el audio antes de subirlo a VeroSec. El panel avisa si se usa un respaldo durante la extracción. Sigue el envío en **En curso** y, desde **Mis llamadas**, abre **Metadatos de la llamada** en el detalle de la evaluación para consultar los números guardados.

En **Ajustes → Campos del nombre de archivo**, activa los campos que quieres incluir y pulsa **Guardar ajustes**. De forma predeterminada se usan **Hora de inicio**, **Duración de interacción** y **Empleado**, en ese orden. Al actualizar, las preferencias guardadas se conservan. Si no marcas ninguno o falta uno de los elegidos, el panel pide un nombre. Para DASH, la extensión también puede identificar la fila por la **Fecha/hora** del reproductor si coincide con una sola **Hora de inicio** en la tabla. Pulsar otra fila no cambia los datos de la llamada ya abierta. Los campos elegidos afectan al nombre, no a los metadatos adjuntos.

En **Dev**, VeroSec guarda los metadatos de los nuevos envíos y los muestra en el detalle de la evaluación. **Producción** aún no los guarda. La extensión añade las horas del clic de extracción, del audio listo y del primer envío cuando el servidor confirma que las admite; con un servidor anterior la subida continúa sin esas marcas.

Para guardar el audio sin enviarlo, abre el desplegable a la derecha de **Extraer y encolar llamada** y elige **Descargar MP4** (o el formato que indique). También puedes volver a descargar una grabación guardada desde **Mis llamadas**. El límite de 50 MiB se aplica al envío a Verosec, no a la descarga local. La extensión no admite archivos de entrada del disco; para subir un audio que ya tienes, usa la web de VeroSec.

La cabecera de **Objetivo diario** combina **Histórico** y **Mis llamadas** del entorno seleccionado sin duplicar evaluaciones. La barra enciende un segmento por llamada; el marcador blanco señala cuántas se esperaban. En **Ajustes** puedes cambiar el objetivo y la escala de la barra de forma independiente. Ambos tienen como valor predeterminado 65; las preferencias guardadas se conservan al actualizar. El tracker está oculto por defecto. Pon **Mostrar estadísticas y progreso diarios** en **ON** y pulsa **Guardar ajustes** para activarlo, sin cambiar el progreso de extracción.
 
El turno de Madrid es de 09:00 a 18:00. La previsión se muestra a partir de los primeros 30 minutos y no descuenta llamadas registradas durante la comida de 14:00 a 15:00, solo el tiempo de trabajo. Verde significa que el objetivo está alcanzado o que el ritmo basta; amarillo, que se proyecta al menos el 90 %; rojo, que queda por debajo.
 
Pulsa el indicador para ver la hora objetivo, el ritmo, el reparto por horas y las duraciones medidas. La burbuja no se abre al pasar el ratón ni al enfocar. Para cerrarla, vuelve a pulsar el indicador, pulsa fuera o usa **Esc**. Si el histórico es parcial, el contador muestra solo el mínimo conocido y no da una previsión exacta. La cobertura indica cuántas llamadas tienen duración medida; las estimaciones no entran en la media. El punto de conexión está en **Ajustes**; el pie muestra el estado, la versión del servidor y el entorno.

**Mis llamadas** e **Histórico** muestran solo el entorno seleccionado. El histórico compartido se carga al abrir la pestaña y muestra las últimas 50 evaluaciones; las API actuales no ofrecen cursor. En Dev, **Hasta el resultado** incluye cola y procesamiento. El detalle separa ese plazo del tiempo de ejecución de la evaluación y muestra las llamadas de referencia cuando el servidor las informa. Si se supera la estimación, el contador sigue en negativo hasta que termine la evaluación. Si Producción no confirma una subida, comprueba el histórico antes de repetirla: la extensión no reenvía automáticamente las subidas con resultado incierto.

El panel detecta audio en las páginas autorizadas de Verint (`*.securitasdirect.local`, `*.securitasdirect.2.local` y `*.vsdpro.local`, por HTTP o HTTPS): DASH, HLS (`.m3u8`, incluidas variantes de audio, segmentos TS, fMP4 y AES-128), audio progresivo (MP4, MP3, WAV, AAC, OGG, WebM), `blob:`, MediaSource, `<audio>`/`<video>` y `srcObject`/MediaStream. Acepta cualquier URL de audio HTTP o HTTPS, con cualquier host, puerto, IP, usuario/contraseña (convertido a Basic) y redirecciones, con cookies de sesión. Chrome pedirá permiso para acceder a cualquier URL porque los CDN pueden estar en otros hosts.

Si Verint ya está abierto y reproduciendo una llamada, abre y desbloquea el panel: la extensión intenta conectarse al reproductor sin recargar la web. Si la cabecera del reproductor coincide con una sola fila por fecha y hora, el panel muestra sus datos sin cambiar la selección de Verint. Si no hay una coincidencia, usa **Seleccionar fila**.

Pulsa **Subir a Verosec** a la izquierda de **Fecha/hora** en el reproductor para encolar la llamada sin abrir el panel lateral. El primer envío de cada documento de Verint pide el PIN en una ventana de la extensión. Se usa el entorno guardado en Ajustes; el botón muestra el estado de la preparación. El panel lateral sigue disponible para descargar las pistas originales.

La descarga intenta primero el service worker; si falla por CORS, contenido mixto o cookies, usa el contexto de la página y, si tampoco puede, las respuestas ya capturadas del reproductor. Para `blob:`/MediaSource se concatenan los fragmentos capturados del SourceBuffer y puede ser necesario reproducir la llamada para completarlos. Si el reproductor ya estaba activo y no ofrece una URL descargable, se puede grabar el audio de la pestaña en tiempo real como WebM previa confirmación. Solo se graba desde ese momento; no se recupera lo que ya sonó. Pulsa **Detener captura** o espera al final.

No uses llamadas reales sin autorización para exportarlas y enviarlas. La subida a Dev se verificó con audio sintético; todavía no se ha probado la descarga completa desde una sesión real de Verint.

Si el panel no encuentra la fila automáticamente, pulsa **Seleccionar fila** y haz clic en cualquier celda de la fila correcta en Verint. El panel toma los campos de toda la fila sin cambiar el audio activo. Revisa los metadatos antes de descargar o encolar. Puedes cancelar con **Esc** o **Cancelar selección**.

La descarga conserva los bytes de audio sin convertirlos a mono ni recodificarlos. Cuando DASH, HLS o MediaSource ofrecen pistas en flujos separados, **Descargar pistas originales** guarda un archivo por flujo. La extensión no asigna automáticamente los nombres «cliente» y «empleado» ni encola solo una de esas pistas. La captura en tiempo real es distinta: graba el audio que reproduce la pestaña, no las pistas originales, y pide confirmación. El análisis STT de VeroSec puede convertir el audio a mono aunque la descarga original conserve sus canales.

## Pruebas

```sh
for f in *.js; do node --check "$f" || exit 1; done
node --test tests/*.test.js
```
