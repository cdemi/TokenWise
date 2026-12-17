import { createRouter, loadOptions } from './router.js';
import { catalog } from './catalog.js';
import { installHooks } from './hooks.js';

// Plugin.define is an identity function in OpenCode 2.5.1. Export its
// portable server shape without making the CLI install the server SDK.
function confirmed(options) {
  return Array.isArray(options?.policy?.subscriptions) && options.policy.subscriptions.length > 0;
}

export default {
  id: 'tokenwise',
  setup(ctx) {
    let router;
    let pending;
    let reloadOnAdmission = false;
    async function load() {
      const options = await loadOptions();
      const created = createRouter(options);
      reloadOnAdmission = !confirmed(options);
      return created;
    }
    const getRouter = async ({ admission = false } = {}) => {
      if (router && admission && reloadOnAdmission) {
        router = undefined;
        reloadOnAdmission = false;
      }
      if (router) return router;
      if (!pending) {
        pending = load().then(created => {
          router = created;
          return created;
        }).finally(() => {
          pending = undefined;
        });
      }
      return pending;
    };
    return installHooks(ctx, {
      getRouter,
      listModels: () => catalog(ctx),
    });
  },
};
