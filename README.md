# playviu-elfutbol-sync

Sincronización nocturna de resultados, jornadas, clasificaciones, hechos y alineaciones de fútbol base de Catalunya
(elfutbol.co) con la base de datos de PlayViu. Corre solo en GitHub Actions (`.github/workflows/elfutbol-daily.yml`).

- Respeta `robots.txt`, espera 2,5 s entre peticiones y trabaja de madrugada (02:00–06:00, hora de Madrid).
- Privacidad: los jugadores se guardan con una clave seudónima (HMAC con un secreto que no está en este repositorio)
  y, como mucho, su primer apellido y dorsal. Nunca el nombre de pila. Los registros no muestran nombres ni fichas.
- Secretos necesarios (Settings › Secrets and variables › Actions): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
  `ELFUTBOL_KEY_SECRET`. Sin ellos el flujo no hace nada.
- Ponerse al día: Actions › «elfutbol.co diario» › Run workflow con `now` y `chain` activados y `match_details` = 3000.

Copia de la carpeta `scraper/` del repositorio privado de la app: los cambios y los tests se hacen allí.
