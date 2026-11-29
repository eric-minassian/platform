import { createColorScheme, createLocalStorage } from '@ui-sdk/core';

/**
 * Light, dark or the device's setting, as in the console: saved in this
 * browser and set on `<html>` as `data-color-scheme`, which the console's
 * stylesheet reads. The layout inlines its script so a dark choice never
 * flashes light.
 */
export const colorScheme = createColorScheme({
  storage: createLocalStorage('platform-docs:color-scheme'),
  global: true,
});
