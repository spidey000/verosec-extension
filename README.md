# Verint Audio a Verosec 2.4.1

## Cargar la extensión en Chrome 120 o posterior

1. Descarga `verosec-extension-2.4.1-chrome.zip` desde [Releases](https://github.com/spidey000/verosec-extension/releases) y descomprímelo.
2. Abre `chrome://extensions` y activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y selecciona la carpeta que contiene `manifest.json`.
4. Recarga Verint y pulsa el icono de la extensión para abrir el panel.

## Enviar el audio de una llamada

1. Abre la llamada en **Verint** y espera a que cargue el reproductor.
2. Pulsa el icono de la extensión y comprueba que el panel muestra la llamada correcta.
3. En **Ajustes → Entorno de VeroSec**, elige **Dev** (predeterminado) o **Producción** y pulsa **Guardar entorno**. Los envíos ya preparados conservan su destino.
4. Revisa **Metadatos de la llamada**. Si corresponde, marca **Llamada previa** y pulsa **Extraer y encolar llamada**.
5. La extensión descarga y une los fragmentos de audio antes de subirlos a VeroSec. Sigue el envío en **En curso** y abre la evaluación desde **Mis llamadas**.

En **Ajustes → Campos del nombre de archivo**, marca los campos que quieres incluir y pulsa **Guardar campos**. De forma predeterminada se usan la hora de inicio y el ANI («Marcado desde»). Si no marcas ninguno o falta uno de los elegidos, el panel pide un nombre. La extensión solo adjunta los datos de la fila que pudo vincular a la reproducción; pulsar otra fila no cambia los datos de la llamada ya abierta. Los campos elegidos afectan al nombre, no a los metadatos adjuntos.

En **Dev**, VeroSec guarda los metadatos de los nuevos envíos y los muestra en el detalle de la evaluación. **Producción** aún no los guarda.

Para guardar el audio sin enviarlo, pulsa **Descargar MP4** en la llamada activa. También puedes volver a descargar una grabación guardada desde **Mis llamadas**. El límite de 50 MiB se aplica al envío a Verosec, no a la descarga local. La extensión no admite archivos de entrada del disco; para subir un audio que ya tienes, usa la web de VeroSec.

**Mis llamadas** e **Histórico** muestran solo el entorno seleccionado. El histórico compartido se carga al abrir la pestaña y muestra las últimas 50 evaluaciones; las API actuales no ofrecen cursor. Dev muestra la posición y, cuando el servidor la ofrece, la espera estimada. Una estimación vencida no significa que la evaluación haya terminado. Si Producción no confirma una subida, comprueba el histórico antes de repetirla: la extensión no reenvía automáticamente las subidas con resultado incierto.

El panel solo detecta audio en las dos páginas Verint autorizadas. Si no se conecta con el reproductor, recarga Verint y vuelve a abrir la llamada. Si detecta audio pero no ofrece una dirección HTTPS permitida, pide a TI habilitar HTTPS para los fragmentos o facilitar la exportación oficial. La extensión no descarga fragmentos por HTTP.

No uses llamadas reales sin autorización para exportarlas y enviarlas. La subida a Dev se verificó con audio sintético; todavía no se ha probado la descarga completa desde una sesión real de Verint.

## Pruebas

```sh
for f in *.js; do node --check "$f" || exit 1; done
node --test tests/*.test.js
```
