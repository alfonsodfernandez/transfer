# Transferencia temporal cifrada

Web privada para pasar archivos entre tus ordenadores. Se entra con contraseña, todo se cifra en el navegador y cada archivo se borra solo a los 15 minutos (o al descargarlo).

- `web/index.html` es la página. Va en **GitHub Pages**.
- `worker/` es el almacén temporal. Va en un **Cloudflare Worker + KV** (gratis).

GitHub Pages solo sirve páginas estáticas: no puede guardar archivos ni borrarlos con temporizador. Por eso hace falta el Worker.

## Instalación (unos 10 minutos)

Necesitas Node.js y una cuenta gratuita de Cloudflare.

### 1. Crear el almacén

```bash
cd worker
npx wrangler login
npx wrangler kv namespace create FILES
```

Copia el `id` que te muestra y pégalo en `wrangler.toml`, en el sitio de `PEGA_AQUI_EL_ID_DEL_NAMESPACE`.
Si tu usuario de GitHub no es `alfonsodfernandez`, cambia también `ALLOWED_ORIGIN`.

### 2. Desplegar el Worker

```bash
npx wrangler deploy
```

Apunta la URL que te devuelve (algo como `https://transfer.tu-subdominio.workers.dev`).

### 3. Poner esa URL en la página

En `web/index.html`, cambia la línea:

```js
const API = "https://transfer.TU-SUBDOMINIO.workers.dev";
```

### 4. Elegir la contraseña

Abre `web/index.html` en el navegador añadiendo `#setup` al final de la dirección (sirve con el archivo local, sin publicar).
Escribe tu contraseña y copia el hash que aparece. Después:

```bash
npx wrangler secret put AUTH_HASH
# pega el hash
```

La contraseña no se guarda en ningún sitio, solo un hash derivado. Para cambiarla, repite este paso.

### 5. Publicar en GitHub Pages

1. Crea un repositorio (por ejemplo `transfer`) y sube `index.html` a la raíz.
2. En **Settings → Pages**, elige *Deploy from a branch*, rama `main`, carpeta `/ (root)`.
3. Tu web quedará en `https://alfonsodfernandez.github.io/transfer/`.

El repositorio puede ser público: el código no contiene ningún secreto.

## Cómo funciona

- **Contraseña**: con PBKDF2 (600.000 iteraciones) se derivan dos claves separadas. Una sirve para autenticarse ante el Worker y la otra para cifrar. La segunda nunca sale del navegador.
- **Cifrado**: AES-256-GCM, incluido el nombre del archivo. Cloudflare solo guarda datos ilegibles.
- **Caducidad**: cada entrada de KV se crea con una caducidad absoluta de 15 minutos y Cloudflare la elimina sola. Con "Borrar al descargar" activado (opción por defecto), se borra al momento.
- **Fuerza bruta**: tras 10 contraseñas incorrectas, esa IP se bloquea 15 minutos.
- **Sin rastro en el navegador**: nada de cookies ni localStorage. Las claves viven solo en memoria y la sesión se bloquea al cerrar la pestaña o tras 10 minutos de inactividad.
- **Límites**: 100 MB por archivo (5 trozos de 20 MB, ajustable con `MAX_CHUNKS` en ambos lados). El plan gratuito de KV permite unas 1.000 escrituras al día: más o menos 1 escritura por cada 20 MB, más 1 por archivo.

## Qué rastro queda de todas formas

- El archivo descargado queda en tu carpeta de Descargas, y la visita queda en el historial del navegador (usa una ventana privada si no lo quieres).
- Cloudflare y GitHub pueden guardar metadatos de las peticiones (IP, hora, tamaño), nunca el contenido.
- La lista de archivos de KV puede tardar unos segundos en actualizarse entre regiones. Si no ves un archivo recién subido, pulsa ↻.
