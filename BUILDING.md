# Building LiteSign

Requires Node.js 22 or newer. There is no frontend build step: plain HTML, CSS and ES modules in `public/`, with the server in `server/`.

## Commands

```sh
npm install
ADMIN_PASSWORD=dev-password-123 BASE_URL=http://localhost:8080 npm start
npm test                       # end-to-end API tests against a throwaway data directory
docker build -t litesign .     # the container image, as CI builds it
```

CI runs `npm ci`, `npm test` and the Docker build.

## Source layout

| Path | What |
| --- | --- |
| `server/server.js` | Express app, routes, security headers and rate limits |
| `server/auth.js` | Admin login and sessions |
| `server/db.js` | SQLite schema and automatic upgrades |
| `server/stamp.js` | Stamps signatures into the PDF and appends the certificate |
| `server/text.js` | Line breaking, fitting and right-to-left order for stamped text |
| `server/fonts.js` | Loads and checks fonts and draws text with HarfBuzz |
| `server/fontstore.js` | Fonts the admin added, and which fonts are switched on |
| `server/fonts/` | Fonts for text Helvetica can't show, with their licences |
| `server/png.js` | Checks submitted signature images |
| `server/mailer.js` | Signing and completion emails |
| `server/config.js` | Environment variables |
| `public/js/editor.js` | Placing fields |
| `public/js/fonts.js` | Adding and choosing fonts |
| `public/js/sign.js` | The signer's page |
| `public/js/pdfview.js` | PDF rendering with pdf.js |
| `public/js/theme.js` | Light, dark and system theme |

**Stack:** Node.js and Express 5, `better-sqlite3`, `pdf-lib`, `@pdf-lib/fontkit`, `harfbuzzjs` and `bidi-js` (stamping PDFs, shaping and ordering text), `pdfjs-dist` (rendering in the browser, served by the app; its bundled Liberation Sans is also used for stamping), `nodemailer`, `multer`, `helmet` and `express-rate-limit`.
