/**
 * The vault's root: the route in the Model (every navigation is a message),
 * the services its pages share (the key steps, over the API, this
 * device's store and the browser's passkeys), and the page for the route.
 */
import { absurd, Layer, Schema } from 'effect';
import { Component, Head, Router, UiSchema } from 'effect/ui';
import { Html, HtmlHead } from 'effect/ui/html';
import { AddPasskeyLive } from './features/AddPasskey.ts';
import { SetupLive } from './features/SetupFlow.ts';
import { UnlockLive } from './features/UnlockPanel.ts';
import { ManagePage, ManagePageLive } from './pages/ManagePage.ts';
import { NotFoundPage } from './pages/NotFoundPage.ts';
import { UnlockPage, UnlockPageLive } from './pages/UnlockPage.ts';
import { VaultRoute } from './routes.ts';
import { Device } from './vault/Device.ts';
import { Keys } from './vault/Keys.ts';
import { Passkeys } from './vault/Passkeys.ts';

const AppMessage = UiSchema.TaggedEnum({ ChangedRoute: { route: VaultRoute } });

/** Every Command's body, over `Keys`: the API (over the entry's HTTP client), the device's store and passkeys. */
const RootLive = Layer.mergeAll(
  ...UnlockPageLive,
  ...ManagePageLive,
  ...UnlockLive,
  ...SetupLive,
  ...AddPasskeyLive,
).pipe(Layer.provideMerge(Keys.layer), Layer.provide([Device.layer, Passkeys.layer]));

export const App = Html.component({
  name: 'App',
  // The first route arrives as a seed; each later one comes from the Router subscription.
  props: Schema.Struct({ route: VaultRoute }),
  model: Schema.Struct({ route: VaultRoute }),
  message: AppMessage,
})
  .make({
    init: ($) => ({ route: $.props.route }),
    update: {
      ChangedRoute: ($, { route }) => $.evolve({ route }),
    },
    subscriptions: ({ model }) => [
      Router.subscription(VaultRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    ],
    head: () => [
      Head.titleTemplate((title) => (title === 'Vault' ? title : `${title} · Vault`)),
      HtmlHead.lang('en'),
    ],
    view: (h, { route }) => {
      switch (route._tag) {
        // Keyed by the whole URL: a new request is a new page.
        case 'Unlock':
          return UnlockPage(h, { key: VaultRoute.print(route), props: { route } });
        case 'Manage':
          return ManagePage(h, { key: 'manage' });
        case 'NotFound':
          return NotFoundPage(h, { key: VaultRoute.printPath(route) });
        default:
          return absurd<never>(route);
      }
    },
  })
  .pipe(Component.provide(RootLive));
