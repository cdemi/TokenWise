import { createRouter, loadOptions } from './router.js';
import { catalog } from './catalog.js';
import { installHooks } from './hooks.js';

// Plugin.define is an identity function in OpenCode 2.5.1 and 2.6.x. Export its
// portable server shape without making the CLI install the server SDK.
export default {
  id: 'tokenwise',
  setup(ctx) {
    let router;
    let configuration;
    let pending;
    async function load() {
      const options = await loadOptions();
      const loaded = JSON.stringify(options);
      if (!router || loaded !== configuration) {
        router = createRouter(options);
        configuration = loaded;
      }
      return router;
    }
    const getRouter = async ({ refresh = false } = {}) => {
      if (router && !refresh && !pending) return router;
      pending ??= load().finally(() => { pending = undefined; });
      return pending;
    };
    return installHooks(ctx, {
      getRouter,
      listModels: () => catalog(ctx),
    });
  },
};
