import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { useStore } from "./store/useStore";
import "./styles.css";

if (import.meta.env.DEV) Object.assign(window, { store: useStore }); // 콘솔 디버깅용

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
