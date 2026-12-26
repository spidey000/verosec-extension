# Verint Audio a Verosec 2.1.0 — informe de revisión

**No instalable en su estado actual.** `originales/` conserva los diez archivos recibidos, sin modificar. Las instrucciones de `leeme.txt` presuponen un paquete que aquí falta. No usar con llamadas reales hasta resolver los bloqueos.

## Bloqueos

1. **Paquete incompleto.** Chrome necesita `manifest.json` y solo existe `manifest.txt`. Tampoco existen los nombres que declara: `background.js`, `bridge.js`, `page-hook.js` y `sidepanel.html`. `sidepanel.txt` y `sidepanelhtml.txt` son idénticos: contienen el cuerpo del panel, sin estilos ni inclusión del JavaScript de `sidepanel (1).txt`. `offscreen.txt` está vacío: no hay documento que cargue el aviso de `offscreenjs.txt`. Renombrar archivos no basta. Recuperar el paquete fuente completo y comprobar apertura, controles y sonido en un perfil aislado.
2. **Credenciales y acceso a grabaciones.** `pagehook.txt` intercepta la cabecera Authorization de solicitudes del reproductor. El canal iniciado desde la página no autentica al remitente; `bridge.txt` reenvía mensajes sin restringir los comandos y `background.txt` usa direcciones derivadas del manifiesto sin verificar su origen antes de enviar la cabecera. Sustituir ese flujo por una exportación autorizada que no exponga credenciales a la página. Reservar las acciones privilegiadas al panel. Confirmar autorización para enviar grabaciones y teléfonos a Dev y para consultar el histórico compartido.
3. **Posible asociación a otra llamada.** El identificador de los metadatos depende del último manifiesto observado, no de la solicitud original. Además, el panel muestra una pestaña pero la extracción consulta de nuevo cuál está activa. Vincular la confirmación a la pestaña y llamada mostradas; cancelar si cambian. Probar dos llamadas consecutivas con respuestas tardías y un cambio de pestaña antes de confirmar.

## Compatibilidad con VeroSec Dev v4.19

- **Histórico:** el listado `GET /api/evaluations` solo declara `limit`. El panel manda `before_id` al cargar más; puede recibir de nuevo la primera página y descartar los duplicados. Acordar paginación con el servidor y probar con más de 50 registros.
- **Espera estimada:** `pollLoop` consulta la cola pero no conserva `estimate`. El panel no muestra la cuenta atrás. Usar `estimate.ready_at` por evaluación, indicar que es aproximada y contemplar datos insuficientes o plazo superado. No marcar completada por tiempo. El módulo anterior basado en `tracked` no es directamente compatible con `operations` de esta versión.
- **Datos locales:** los errores definitivos de subida pueden dejar el audio en IndexedDB sin caducidad. Ofrecer borrado, limitar la retención y diferenciar un error de una llamada ya enviada. Comprobar la recuperación tras cerrar Chrome durante una subida con la misma clave de idempotencia.

## Alcance de las comprobaciones

El manifiesto es JSON válido de versión 3 y los cinco scripts pasan `node --check`. Se contrastaron los nombres de archivos, el HTML y los parámetros publicados en OpenAPI. Dev respondió `ok` en `/api/health` y la cola devolvió `missing_ids` para un identificador inexistente. La apertura automatizada de Chrome agotó el tiempo de espera. No se validaron extracción, subida, reproducción ni notificaciones de extremo a extremo. No se enviaron grabaciones ni se consultó contenido de llamadas.
