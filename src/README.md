# Auto insurance — app source

`server/` is the Node backend and admin panel (zero npm dependencies, Node 22.13+ / 24 in Docker).
`index.html` is a placeholder home until the car-insurance landing page is built; extra pages can be
made in the admin's page builder (served at `/p/<slug>`). `js/` holds the shared trackers (heat map,
session recording, site tag) and `assets/ivr/` the voice-call clips.

The Nutriherbs product pages this copy started from have been removed. See `../auto_insurance_state.md`
for the full history and `../DEPLOY.md` for the Hostinger VPS setup.
