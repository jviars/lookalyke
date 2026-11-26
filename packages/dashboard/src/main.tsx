import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./App";
import { boot } from "./data/store";
import { ThemeProvider } from "./theme/ThemeProvider";
import "./styles/base.css";
import "./styles/shell.css";
import "./styles/ui.css";
import "./styles/activity.css";
import "./styles/service.css";
import "./styles/phone.css";
import "./styles/break.css";
import "./styles/apps.css";
import "./styles/auth.css";
import "./styles/setup.css";
import "./styles/connect.css";
import "./styles/mobile.css";

boot();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </ThemeProvider>
  </StrictMode>,
);
