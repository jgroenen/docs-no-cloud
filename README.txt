# DOCS no cloud

Today I watched the https://docs.numerique.gouv.fr/home/
I was wondering: what if no login was needed? What if no cloud storage was used?
So I am using Claude to create a PoC: using the same libs (BlockNoteJS + Yjs), but with Nostr to setup a connection.
## Development
The site is static (GitHub Pages). Third-party code is bundled locally into vendor.js:

    npm install
    npm run build     # regenerates vendor.js and fonts/, commit both

Serve over http for local testing (ES modules do not work from file://):

    python3 -m http.server 8000

See ARCHITECTURE.md for the encryption and security model.
