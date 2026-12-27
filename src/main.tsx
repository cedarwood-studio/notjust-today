import { render } from "preact";
import { App } from "./ui/App";
import { createHttpClient } from "./sources/client";
import "./styles.css";

render(<App client={createHttpClient()} />, document.getElementById("app")!);

// The service worker (src/sw/) keeps the app's own files, so the app opens with no connection. Only the app registers
// it, never the home page. A browser without one (some private windows) works as before, online only.
if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
