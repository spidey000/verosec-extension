# Verint Audio a Verosec 2.1.0

## Cargar la extensión en Chrome

1. Abre `chrome://extensions` y activa **Modo de desarrollador**.
2. Pulsa **Cargar descomprimida** y selecciona la raíz de este repositorio, donde está `manifest.json`.
3. Pulsa el icono de Verosec para abrir el panel.

## Enviar el audio de una llamada

1. Abre la llamada en **Verint** y espera a que cargue el reproductor.
2. Pulsa el icono de la extensión y comprueba que el panel muestra la llamada correcta.
3. En **Ajustes → Entorno de VeroSec**, elige **Dev** (predeterminado) o **Producción** y pulsa **Guardar entorno**. Los envíos ya preparados conservan su destino.
4. Si corresponde, marca **Llamada previa** y pulsa **Extraer y encolar llamada**. Si faltan los datos para nombrar la grabación, el panel te pedirá un nombre.
5. La extensión descarga y une los fragmentos de audio antes de subirlos a VeroSec. Sigue el envío en **En curso** y abre la evaluación desde **Mis llamadas**.

La extensión no admite archivos del disco. Para subir un audio que ya tienes, usa la web de VeroSec.

**Mis llamadas** e **Histórico** muestran solo el entorno seleccionado. El histórico es compartido y muestra las últimas 50 evaluaciones. Dev muestra la posición en cola. Si Producción no confirma una subida, comprueba el histórico antes de repetirla: la extensión no reenvía automáticamente las subidas con resultado incierto.

No uses llamadas reales sin autorización para exportarlas y enviarlas. La subida a Dev se verificó con audio sintético; todavía no se ha probado la descarga completa desde una sesión real de Verint.

## Mejoras recomendadas

1. **Asociar los metadatos con la solicitud original.** Probar respuestas tardías cuando se abren varias llamadas seguidas; no atribuir automáticamente metadatos a otra llamada.
2. **Usar una exportación autorizada.** El puente solo admite eventos del reproductor y el descargador restringe los destinos y rechaza redirecciones. Eso no autentica los eventos generados por la página ni elimina el tratamiento de la cabecera `Authorization`. Preferir la exportación oficial de Verint; limitar la retención del audio temporal y permitir borrarlo.
3. **Mostrar la espera estimada de la cola.** Guardar `estimate.ready_at` por operación y mostrar una cuenta atrás aproximada. Si no hay datos o se supera la estimación, continuar el seguimiento. Solo el estado del servidor confirma que terminó.
4. **Ampliar el histórico.** Incorporar paginación cuando el servidor admita un cursor para `GET /api/evaluations`.
5. **Validar la recuperación tras cerrar Chrome.** En Dev, probar la pérdida de respuesta con la misma clave de idempotencia; en Producción, comprobar que el resultado incierto no lanza un segundo envío.
