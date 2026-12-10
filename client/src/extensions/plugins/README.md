# Extensions

Drop extension modules in this folder. Every `.ts`/`.tsx` file that
default-exports `defineExtension(...)` is loaded automatically at build time —
no core file needs to change.

```ts
import { defineExtension } from '../api';

export default defineExtension({
  id: 'customer',
  // menuItems, tools, palette...
});
```

Plain `.css` files in this folder are imported globally. (CSS-module class
maps are not exposed by this loader.)

`*.example` files are **not** loaded. Copy one, drop the `.example` suffix, and
edit it.

See [`docs/extensions.md`](../../../../docs/extensions.md) for the full API,
rules, and customer-branch workflow.
