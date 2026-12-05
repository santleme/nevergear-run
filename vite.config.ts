import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';
import { attachRelay } from './server/relay.ts';

export default defineConfig({
  plugins: [
    {
      // Multiplayer shares the dev and preview servers, so there is nothing else to start.
      name: 'trail-relay',
      configureServer: (server) => void (server.httpServer && attachRelay(server.httpServer)),
      configurePreviewServer: (server) => attachRelay(server.httpServer, true),
    },
  ],
  server: { host: 'localhost', port: 5173 },
  build: {
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        showcase: fileURLToPath(new URL('./showcase.html', import.meta.url)),
        game: fileURLToPath(new URL('./game.html', import.meta.url)),
      },
    },
  },
});
