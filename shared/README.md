# Shared modules

Plain JavaScript modules that both the server and the browser import. Each `<name>.mjs` has its types beside it in
`<name>.d.mts`.

Everything here can reach the browser: keep it free of secrets, Node built-ins and imports from outside this
directory. The frontend build and CI treat the whole directory as an input of both sides, so a new module needs no
registration. Its tests live in `server/`.
