# Fallen SMaker WhatsApp Bot

Bot de servidor para convertir videos, GIF e imágenes en stickers WebP usando FFmpeg y enviar el resultado en WhatsApp con Baileys. La conversión aplica la optimización por tamaño de [src/convert.js](../src/convert.js): prueba resoluciones, FPS y calidad progresivamente, con límite configurable de hasta 1 MB.

## Comandos

Envía el comando como respuesta a un video, GIF o imagen:

| Comando | Resultado |
| --- | --- |
| `.p1` | Primeros 10 segundos como máximo, manteniendo proporción y rellenando el cuadrado de 512×512 con bordes transparentes. |
| `.p2` | Primeros 10 segundos como máximo, escala y recorta para llenar 512×512. |
| `.p3` | Video completo, proporción conservada y relleno transparente; adapta FPS, resolución y calidad para intentar caber. |
| `.p4` | Video completo, recortado para llenar el cuadrado; adapta FPS, resolución y calidad para intentar caber. |

Los videos más cortos de 10 segundos se conservan completos en `.p1` y `.p2`. Las imágenes se envían como stickers estáticos.

El límite de WebP predeterminado es 1,000,000 bytes, igual que la conversión local. Se puede ajustar entre 100,000 y 1,000,000 con `MAX_STICKER_BYTES`. `.p3` y `.p4` conservan la duración completa; para videos extremadamente largos o complejos, FFmpeg podría no conseguir un archivo válido bajo el límite ni siquiera tras los intentos de compresión, en cuyo caso el bot informa el error en el chat en vez de enviar un sticker que exceda el tamaño.

## Audio y stickerAudio

Cuando el video contiene audio, FFmpeg extrae el mismo tramo temporal empleado por el modo y lo codifica como Ogg/Opus, mono, 48 kHz. Baileys envía primero el sticker y luego el audio como un **mensaje de audio separado**. No proporciona el flujo de subida/vinculación al payload interno `stickerAudio` de WhatsApp Web; por eso el audio no se reproduce dentro del sticker. El módulo `stickerAudio` de la extensión web usa APIs internas no disponibles en este bot de servidor.

Los WebP incluyen metadatos EXIF del paquete **Fallen SMaker**, autor **FallenRF**.

## Ejecutar localmente

Requiere Node.js 20 o posterior, Git y FFmpeg con los codificadores `libwebp` y `libopus` (también `ffprobe`). Git es necesario porque Baileys resuelve una de sus dependencias desde GitHub.

```sh
npm install
npm start
```

La primera vez, escanea el QR mostrado en la consola desde WhatsApp > Dispositivos vinculados. Las credenciales quedan en `.auth_info_baileys/`; mantenlas privadas. El endpoint HTTP `GET /health` escucha en `PORT` o el puerto 3000.

Se pueden definir `FFMPEG_PATH`, `FFPROBE_PATH`, `AUTH_DIR`, `LOG_LEVEL` y `MAX_STICKER_BYTES` como variables de entorno.

## Ejecutar en Replit

1. Importa el workspace/proyecto en Replit y abre la carpeta `fallen-smaker-bot` como raíz del Repl.
2. `replit.nix` instala Node.js y FFmpeg; `.replit` usa `npm start`.
3. Pulsa **Run** y escanea el QR desde WhatsApp > Dispositivos vinculados.
4. Conserva el almacenamiento de `.auth_info_baileys/` entre reinicios y no publiques esa carpeta. Para despliegues con filesystem efímero, configura almacenamiento persistente.
5. El servidor HTTP keep-alive escucha en `process.env.PORT || 3000`.

Visita [FallenRF en itch.io](https://fallenrf.itch.io).

## Pruebas

```sh
npm test
```

Consulte [LICENSE.md](./LICENSE.md) para la licencia PolyForm Noncommercial 1.0.0.
