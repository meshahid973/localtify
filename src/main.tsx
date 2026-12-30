import "./index.css";
import ReactDOM from "react-dom/client";
import App from "./App";
import { AppErrorBoundary } from "./app/AppErrorBoundary";
import { isAndroidApp } from "./app/platform";

/* Global typography, design tokens, and theme variables. */
import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/600.css";
import "@fontsource/space-grotesk/700.css";
import "./styles/tokens.css";
/* Vendor utilities only: omit Tailwind Preflight to preserve the existing design. */
import "./styles/vendor-tailwind.css";
import "./styles/themes.css";

/* Shared renderer primitives. */
import "./shared/ui/view-ui.css";
import "./shared/ui/controls.css";

/* Performance overrides intentionally stay last in the renderer cascade. */
import "./features/shell/performance.css";

const root = ReactDOM.createRoot(document.getElementById("root")!);
const render = () => root.render(<AppErrorBoundary><App /></AppErrorBoundary>);

if (isAndroidApp()) {
  void import("./platform/android").then(android => android.installAndroidBridge()).then(render).catch(() => {
    root.render(<main className="appCrashBoundary" role="alert"><section className="appCrashCard">
      <h1>Couldn’t open your phone library</h1>
      <p>Your saved data has not been cleared. Check device storage and try again.</p>
      <button type="button" className="appCrashPrimary" onClick={() => window.location.reload()}>Retry</button>
    </section></main>);
  });
} else render();
