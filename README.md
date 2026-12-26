# Verint Audio a Verosec 2.1.0

## Cargar la extensión en Chrome

1. Abre `chrome://extensions` y activa **Modo de desarrollador**.
2. Pulsa **Cargar descomprimida** y selecciona la raíz de este repositorio, donde está `manifest.json`.
3. Pulsa el icono de Verosec para abrir el panel.

Esta versión apunta a **VeroSec Dev**. No usar con llamadas reales hasta confirmar la autorización para exportar y enviar las grabaciones, y validar la asociación entre audio y llamada. El histórico de Dev es compartido: **Mis llamadas** muestra las operaciones guardadas por la extensión; **Histórico** no es una vista privada.

## Mejoras recomendadas

1. **Fijar la llamada que se confirma.** Enviar `tabId` y `streamId` con las acciones del panel, rechazar si ya no corresponden a la llamada mostrada y asociar cada respuesta de metadatos con su solicitud original. Probar cambios de pestaña y respuestas tardías.
2. **Usar una exportación autorizada.** El puente solo admite eventos del reproductor y el descargador restringe los destinos y rechaza redirecciones. Eso no autentica los eventos generados por la página ni elimina el tratamiento de la cabecera `Authorization`. Preferir la exportación oficial de Verint; limitar la retención del audio temporal y permitir borrarlo.
3. **Mostrar la espera estimada de la cola.** Guardar `estimate.ready_at` por operación y mostrar una cuenta atrás aproximada. Si no hay datos o se supera la estimación, continuar el seguimiento. Solo el estado del servidor confirma que terminó.
4. **Acordar la paginación del histórico.** El panel envía `before_id`, pero `GET /api/evaluations` en Dev solo documenta `limit`. No ofrecer «Cargar más» hasta que el servidor admita el cursor o se use un endpoint que lo soporte.
5. **Hacer recuperable cada subida.** Probar cierre de Chrome y pérdida de respuesta con la misma clave de idempotencia. Distinguir fallos recuperables y definitivos, y mostrar «Reintentar» como un botón separado de la tarjeta.
