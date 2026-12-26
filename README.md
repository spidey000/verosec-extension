# Verint Audio a Verosec 2.1.0

## Cargar la extensión en Chrome

1. Abre `chrome://extensions` y activa **Modo de desarrollador**.
2. Pulsa **Cargar descomprimida** y selecciona la raíz de este repositorio, donde está `manifest.json`.
3. Pulsa el icono de Verosec para abrir el panel.

En **Ajustes → Entorno de VeroSec**, elige **Dev** (predeterminado) o **Producción** y pulsa **Guardar entorno**. Cada operación conserva el destino que tenía al confirmarla. **Mis llamadas** e **Histórico** muestran solo el entorno seleccionado. El histórico es compartido y muestra las últimas 50 evaluaciones.

Dev admite posición en cola y recuperación por clave de idempotencia. Producción consulta el detalle de cada evaluación; si no confirma una subida, revisa el histórico antes de repetirla. La extensión no reenvía automáticamente una subida de Producción con resultado incierto.

No usar con llamadas reales hasta confirmar la autorización para exportar y enviar las grabaciones. El panel verifica la llamada activa antes de extraerla; si no puede asociar los metadatos, solicita un nombre manual.

## Mejoras recomendadas

1. **Asociar los metadatos con la solicitud original.** Probar respuestas tardías cuando se abren varias llamadas seguidas; no atribuir automáticamente metadatos a otra llamada.
2. **Usar una exportación autorizada.** El puente solo admite eventos del reproductor y el descargador restringe los destinos y rechaza redirecciones. Eso no autentica los eventos generados por la página ni elimina el tratamiento de la cabecera `Authorization`. Preferir la exportación oficial de Verint; limitar la retención del audio temporal y permitir borrarlo.
3. **Mostrar la espera estimada de la cola.** Guardar `estimate.ready_at` por operación y mostrar una cuenta atrás aproximada. Si no hay datos o se supera la estimación, continuar el seguimiento. Solo el estado del servidor confirma que terminó.
4. **Ampliar el histórico.** Incorporar paginación cuando el servidor admita un cursor para `GET /api/evaluations`.
5. **Validar la recuperación tras cerrar Chrome.** En Dev, probar la pérdida de respuesta con la misma clave de idempotencia; en Producción, comprobar que el resultado incierto no lanza un segundo envío.
