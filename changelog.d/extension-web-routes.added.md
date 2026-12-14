- **Extension authors:** `api.registerWebRoute(path, handler)` serves a
  handler at `/ext/<path>` on the Web UI, any method, to the operator only
  (basic auth or the full session it mints), with a write also needing the
  page's own origin. `api.registerWebScript(file)` loads a JavaScript module
  in the operator's page after the app. Together they let a host add a
  console control (a microphone, a file drop) as an extension, without
  patching the host or its bundle.
