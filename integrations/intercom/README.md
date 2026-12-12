# Intercom integration

This optional owner module treats `intercom_message` custom messages as input
boundaries for Session Context selection, preserving their original role,
content and details.

Bridge core does not import this module or detect Intercom automatically. Enable
it explicitly in owner configuration:

```json
{
  "compatibilityModules": [
    {
      "module": "/absolute/path/to/pi-mcp-bridge/integrations/intercom/index.mjs"
    }
  ]
}
```

Disabling this module restores ordinary custom-message grouping. Restart Bridge
after configuration changes. The module does not install or start the native Pi
extension.

Run its isolated lifecycle test with:

```sh
node --test integrations/intercom/index.test.mjs
```
