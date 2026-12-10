import { createApi } from './api.js';
import { configuration } from './config.js';
import { Store } from './store.js';

const config = configuration();
const store = new Store(config);
const app = createApi(config, store);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    app.server.closeAllConnections();
    void app.close().finally(() => store.close());
  });
}
try {
  const address = await app.listen({ host: config.host, port: config.port });
  process.stdout.write('Knowledge Interview ' + address + '\n');
} catch (error) {
  store.close();
  throw error;
}
