# Aerial Pulse

A zero-build `three.js` globe that renders a cinematic Earth and draws animated air corridors from free public flight-route data.

## Run it

Serve the folder over HTTP and open the local URL in a browser:

```bash
python3 -m http.server 4173
```

Then open `http://localhost:4173`.

## Notes

- The page loads the public OpenFlights airport and route snapshots at runtime.
- If the remote snapshot is unavailable, it falls back to the bundled sample network in `src/data/fallback-network.js`.
- The globe texture is painted in-browser from public world country geometry plus procedural atmosphere, stars, and cloud layers.
